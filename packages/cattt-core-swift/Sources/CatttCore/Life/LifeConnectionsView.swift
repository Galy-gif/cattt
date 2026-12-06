#if canImport(SwiftUI)
import SwiftUI

@MainActor public struct LifeConnectionsView: View {
  public let api: CloudAPIClient
  @Environment(\.dismiss) private var dismiss
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @State private var overview: LifeOverview?
  @State private var provider = "notion"
  @State private var pages = ""
  @State private var databases = ""
  @State private var gmailQuery = ""
  @State private var notice = ""
  @State private var busy = false
  @State private var disconnecting: LifeConnection?
  @State private var snoozing: LifeItem?
  @State private var reminderTime = Date()
  private let categories = [("course", "课程与作业"), ("travel", "出行"), ("bill", "账单"), ("other", "其他生活事项")]
  public init(api: CloudAPIClient) { self.api = api }
  public var body: some View {
    NavigationStack {
      Form {
        Section {
          Text("把已有的课程、行程交给我留意。有值得提醒的变化，我会来找你。")
          Text("只读取你选定的范围，默认仅你可见。资料会由小院配置的模型识别；不会发送邮件或修改 Notion。你可以关闭某类提醒，也可以随时断开连接。")
            .font(.footnote).foregroundStyle(.secondary)
        }
        if !notice.isEmpty { Section { Text(notice).font(.callout).accessibilityIdentifier("life-notice") } }
        if let overview {
          ForEach(overview.connections.filter { $0.status != "disconnected" }) { connection in
            Section(connection.provider == "gmail" ? "Gmail" : "Notion") {
              Text(status(connection)).font(.callout)
              if let at = connection.lastSyncedAt { Text("上次同步：\(Date(timeIntervalSince1970: Double(at) / 1000).formatted(date: .abbreviated, time: .shortened))").font(.caption).foregroundStyle(.secondary) }
              ForEach(categories, id: \.0) { category in
                Toggle(category.1, isOn: Binding(get: { connection.scope.categories.contains(category.0) }, set: { enabled in
                  perform {
                    var values = connection.scope.categories.filter { $0 != category.0 }; if enabled { values.append(category.0) }
                    _ = try await api.setLifeCategories(connection.id, categories: values); await reload()
                  }
                })).disabled(busy)
              }
              HStack {
                Button("现在同步") { perform { self.overview = try await api.syncLife(connection.id) } }
                  .disabled(busy || connection.status == "connecting")
                Spacer()
                Button("断开连接", role: .destructive) { disconnecting = connection }.disabled(busy)
              }
            }
          }
          Section("连接一个信息源") {
            Picker("信息源", selection: $provider) { Text("Notion").tag("notion"); Text("Gmail").tag("gmail") }
            if provider == "notion" {
              TextField("课程页面链接，每行一个", text: $pages, axis: .vertical).lineLimit(1...3)
              TextField("课程数据库链接（可选）", text: $databases, axis: .vertical).lineLimit(1...3)
              Text("先粘贴想让我看的页面或数据库链接，授权时再选择相同内容。子页面需要单独选择。")
                .font(.caption).foregroundStyle(.secondary)
            } else {
              TextField("邮件范围，如 label:课程 newer_than:30d", text: $gmailQuery, axis: .vertical).lineLimit(1...3)
              Text("使用 Gmail 搜索条件限定范围，例如学校发件人或课程标签。首次最多读取 50 封；范围过大时会请你缩小，不会悄悄漏读。")
                .font(.caption).foregroundStyle(.secondary)
            }
            if overview.connections.contains(where: { $0.provider == provider && ["active", "error"].contains($0.status) }) {
              Text("调整读取范围或重新授权前，请先断开上方的当前连接。").font(.caption).foregroundStyle(.secondary)
            } else if overview.available[provider] == true {
              Button("授权并开始留意") { authorize() }.disabled(busy || (provider == "notion" ? pages.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && databases.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty : gmailQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            } else { Text("这项连接还在准备中，暂时无法授权。").foregroundStyle(.secondary) }
          }
          Section("我在替你惦记") {
            if overview.items.isEmpty { Text("还没有识别到事项。有明确日期的内容才会安排提醒。").foregroundStyle(.secondary) }
            ForEach(overview.items) { item in
              VStack(alignment: .leading, spacing: 8) {
                Text(item.title).font(.headline)
                if let at = item.dueAt {
                  Text(Date(timeIntervalSince1970: Double(at) / 1000).formatted(date: .abbreviated, time: item.dateOnly ? .omitted : .shortened)).font(.subheadline)
                } else { Text("日期待核实，暂不自动提醒").font(.subheadline).foregroundStyle(.secondary) }
                Text(item.evidence).font(.caption).foregroundStyle(.secondary).lineLimit(4)
                if let url = URL(string: item.sourceURL), ["https"].contains(url.scheme ?? "") { Link("查看来源", destination: url) }
                if item.status == "needs_review" {
                  Text("来源中的日期不一致，暂不自动提醒。请查看来源后选择采用哪条。").font(.caption).foregroundStyle(.secondary)
                  Button("以这条为准") { respond(item, "use") }.disabled(busy)
                }
                if let at = item.snoozeUntil, at > Int(Date().timeIntervalSince1970 * 1000) {
                  Text("稍后提醒：\(Date(timeIntervalSince1970: Double(item.nextReminderAt ?? at) / 1000).formatted(date: .abbreviated, time: .shortened))").font(.caption).foregroundStyle(.secondary)
                }
                if let details=item.details { Text(details).font(.caption).foregroundStyle(.secondary) }
                if item.status == "needs_correction" {
                  Text("已反馈，将核查这条信息。相关提醒已暂停；具体哪里不对，可以直接在聊天里告诉我。").font(.caption).foregroundStyle(.secondary)
                }
                if ["open", "needs_review", "needs_correction"].contains(item.status) {
                  HStack {
                    Button("已处理") { respond(item, "done") }
                    Menu("更多") {
                      Button(item.acknowledged == true ? "已知晓" : "知道了") { respond(item, "acknowledge") }.disabled(item.acknowledged == true)
                      if item.status == "open", let at = item.dueAt, at > Int(Date().timeIntervalSince1970 * 1000) + 60000 {
                        Button("换个时间提醒") {
                          reminderTime = Date(timeIntervalSince1970: Double(min(at - 60000, Int(Date().timeIntervalSince1970 * 1000) + 3600000)) / 1000)
                          snoozing = item
                        }
                      }
                      Button("信息有误，先暂停") { respond(item, "incorrect") }
                      Button("这件事不再提醒") { respond(item, "dismiss") }
                    }
                  }.disabled(busy)
                } else {
                  Text(item.status == "done" ? "已处理" : item.status == "dismissed" ? "已停止提醒" : item.status == "source_unavailable" ? "来源暂不可用，已暂停提醒；不代表事情取消" : "来源明确已取消").font(.caption).foregroundStyle(.secondary)
                }
              }.padding(.vertical, 4)
            }
          }
        } else { Section { if busy { ProgressView("正在读取连接状态") } else { Button("重新读取") { Task { await reload() } } } } }
      }
      .formStyle(.grouped)
      .navigationTitle("替我惦记")
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }; ToolbarItem(placement: .primaryAction) { Button("刷新") { Task { await reload() } }.disabled(busy) } }
      .sheet(item: $snoozing) { item in
        NavigationStack {
          Form {
            Text(item.title)
            DatePicker("提醒时间", selection: $reminderTime, displayedComponents: [.date, .hourAndMinute])
            Text("请选择截止前的时间。明确约定的提醒按这个时间执行，是否弹窗遵循系统设置。你也可以直接在聊天里告诉我。").font(.footnote).foregroundStyle(.secondary)
          }
          .navigationTitle("稍后提醒")
          .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { snoozing = nil } }
            ToolbarItem(placement: .confirmationAction) {
              Button("保存") {
                respond(item, "snooze", until: Int(reminderTime.timeIntervalSince1970 * 1000)); snoozing = nil
              }.disabled(reminderTime <= Date() || Int(reminderTime.timeIntervalSince1970 * 1000) >= (item.dueAt ?? 0))
            }
          }
        }
        #if os(macOS)
        .frame(minWidth: 400, minHeight: 240)
        #endif
      }
      .task { await reload() }
      .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await reload() } } }
      .confirmationDialog("断开后会停止读取并清除已导入的事项与相关提醒。", isPresented: Binding(get: { disconnecting != nil }, set: { if !$0 { disconnecting = nil } }), titleVisibility: .visible) {
        if let connection = disconnecting { Button("断开连接", role: .destructive) { perform { _ = try await api.disconnectLife(connection.id); disconnecting = nil; await reload() } } }
        Button("取消", role: .cancel) { disconnecting = nil }
      }
    }
    #if os(macOS)
    .frame(minWidth: 520, idealWidth: 600, minHeight: 560, idealHeight: 700)
    #endif
  }
  private func status(_ c: LifeConnection) -> String {
    if c.status == "connecting" { return "等待完成授权，返回后点刷新查看。" }
    if c.status == "active" { return c.lastSyncedAt == nil ? "已授权，正在准备首次同步。" : "正在替你留意" }
    return ["authorization_required": "授权已失效，请重新连接。", "scope_too_large": "所选内容较多，请缩小范围后重新连接。", "source_unavailable": "来源暂时无法读取，旧信息不会继续触发提醒。", "rate_limited": "来源暂时繁忙，稍后会自动重试。", "sync_failed": "同步未完成，请检查模型配置后重试。"] [c.lastError ?? ""] ?? "同步暂未完成，请稍后重试。"
  }
  private func reload() async {
    do { overview = try await api.lifeOverview(); notice = "" }
    catch { notice = "暂时没读到连接状态，请稍后重试。" }
  }
  private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
    guard !busy else { return }; busy = true; notice = ""
    Task { defer { busy = false }; do { try await operation() } catch { notice = "这次操作未完成，请检查连接或输入后重试。" } }
  }
  private func authorize() {
    perform {
      let scope = try LifeScope(notionPages: provider == "notion" ? LifeScope.notionIDs(pages) : [], notionDatabases: provider == "notion" ? LifeScope.notionIDs(databases) : [], gmailQuery: provider == "gmail" ? gmailQuery : "")
      let result = try await api.connectLife(provider: provider, scope: scope)
      await reload(); notice = "请在授权页面完成连接，再回到这里查看同步结果。"
      openURL(result.url)
    }
  }
  private func respond(_ item: LifeItem, _ action: String, until: Int? = nil) { perform { _ = try await api.respondLife(item.id, action: action, until: until); await reload() } }
}

/// A compact, dismissible invitation inside the owner's existing chat.
@MainActor public struct LifeChatEntry: View {
  public let api: CloudAPIClient
  public let memberId: String
  @State private var showing = false
  @State private var dismissed = false
  @State private var connected = true
  public init(api: CloudAPIClient, memberId: String) { self.api = api; self.memberId = memberId }
  public var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if !connected && !dismissed {
        Text("有怕忘的课程或安排吗？把 Notion 或 Gmail 连给我，我替你留意。").font(.callout)
        HStack {
          Button("交给团子留意") { showing = true }
          Spacer()
          Button("以后再说") { dismissed = true; UserDefaults.standard.set(true, forKey: "life-intro-" + memberId) }.foregroundStyle(.secondary)
        }
      } else { Button { showing = true } label: { Label("替我惦记", systemImage: "tray") }.font(.callout) }
    }
    .padding(.horizontal, 16).padding(.vertical, 8)
    .sheet(isPresented: $showing, onDismiss: { Task { await load() } }) { LifeConnectionsView(api: api) }
    .task(id: memberId) { dismissed = UserDefaults.standard.bool(forKey: "life-intro-" + memberId); await load() }
  }
  private func load() async { if let state = try? await api.lifeOverview() { connected = state.connections.contains { $0.status != "disconnected" } } }
}
#endif
