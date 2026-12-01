import EventKit
import SwiftUI

struct V2ResourceEdit: Identifiable {
    let id = UUID()
    let title: String
    let text: String
    var catAllowed: Bool?
    var replacing: UUID?
    var currentText: String?
    var onSaved: (() -> Void)? = nil
    let makeAction: (String, Bool) -> V2ResourceAction
}

struct V2ResourceEditor: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var resources: V2ResourceStore
    let edit: V2ResourceEdit
    @FocusState private var focused: Bool
    @State private var text: String
    @State private var catAllowed: Bool
    @State private var failed = false

    init(resources: V2ResourceStore, edit: V2ResourceEdit) {
        self.resources = resources
        self.edit = edit
        _text = State(initialValue: edit.text)
        _catAllowed = State(initialValue: edit.catAllowed ?? false)
    }

    private var isDiary: Bool { edit.makeAction("", false).area == .diary }
    private var limit: Int { isDiary ? 20_000 : 2_000 }
    private var normalized: String { isDiary ? text : text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var length: Int { normalized.utf16.count }
    private var placeholder: String {
        if isDiary { return "现在在想什么…" }
        if edit.title.contains("回避") { return "写下不想再被提起的话题…" }
        return "写下更准确的内容…"
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ZStack(alignment: .topLeading) {
                        if text.isEmpty {
                            Text(placeholder)
                                .font(Typo.sans(15))
                                .foregroundStyle(Palette.ink4)
                                .padding(.horizontal, 13)
                                .padding(.vertical, 16)
                                .allowsHitTesting(false)
                        }
                        TextEditor(text: $text)
                            .font(Typo.sans(15))
                            .foregroundStyle(Palette.ink)
                            .scrollContentBackground(.hidden)
                            .focused($focused)
                            .frame(height: 160)
                            .padding(8)
                            .accessibilityLabel(isDiary ? "日记正文" : edit.title)
                            .accessibilityIdentifier("v2ResourceDraft")
                    }
                    .background(Palette.card, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                    if edit.catAllowed != nil {
                        Toggle("允许团子阅读", isOn: $catAllowed).tint(Palette.accent)
                        Text("你和伴侣都可以阅读这条日记。").font(Typo.sans(13)).foregroundStyle(Palette.ink2)
                    }
                    if let current = edit.currentText {
                        SectionTitle(text: "电脑上的当前版本")
                        Text(current).font(Typo.sans(14)).textSelection(.enabled)
                    }
                    if length > limit { Text("内容过长，请缩短后再保存。").font(Typo.sans(13)).foregroundStyle(Palette.accent) }
                    if failed, let error = resources.storageError ?? resources.inputError {
                        Text(error).font(Typo.sans(13)).foregroundStyle(Palette.accent)
                    }
                }.padding(20)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { PageBackground().ignoresSafeArea() }
            .navigationTitle(edit.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        if resources.submit(edit.makeAction(normalized, catAllowed), replacing: edit.replacing) {
                            edit.onSaved?()
                            dismiss()
                        } else {
                            failed = true
                        }
                    }
                    .disabled(resources.busy || normalized.trimmed.isEmpty || length > limit)
                }
            }
            .onAppear { focused = true }
        }
        .tint(Palette.ink)
        .preferredColorScheme(.light)
    }
}

struct V2ResourceNotice: View {
    let message: String
    var body: some View {
        Text(message)
            .font(Typo.sans(13))
            .foregroundStyle(Palette.ink2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 5)
    }
}

struct V2PendingResourceRow: View {
    @ObservedObject var resources: V2ResourceStore
    let item: V2ResourcePending
    var review: (() async -> Void)?
    var edit: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(item.action.title).font(Typo.sans(14, weight: .medium))
            if let draft = item.action.draftText {
                Text(draft).font(Typo.sans(14)).lineLimit(3).textSelection(.enabled)
            }
            V2ResourceNotice(message: resources.transmitting == item.id ? "正在提交…" : item.explanation)
            if item.problem?.canReplay != false {
                TextLink(text: item.memoryReceipt == nil ? "重试原请求" : "查询处理结果", size: 13) {
                    Task { await resources.transmit(item.id) }
                }
                    .disabled(resources.busy)
            } else {
                HStack(spacing: 16) {
                    if let review, item.problem == .conflict {
                        TextLink(text: "读取当前版本", size: 13) { Task { await review() } }
                    }
                    if let edit { TextLink(text: "核对草稿", size: 13, action: edit) }
                    TextLink(text: item.action.draftText == nil ? "清除此提示" : "丢弃草稿", size: 13) {
                        resources.dismissFailed(item)
                    }
                }.disabled(resources.busy)
            }
        }
        .foregroundStyle(Palette.ink)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.inset, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
    }
}

struct V2ResourceConfirmation: Identifiable {
    let id = UUID()
    let action: V2ResourceAction
    let explanation: String
}

extension View {
    func v2ResourceConfirmation(_ selection: Binding<V2ResourceConfirmation?>, resources: V2ResourceStore) -> some View {
        alert(selection.wrappedValue?.action.title ?? "", isPresented: Binding(
            get: { selection.wrappedValue != nil }, set: { if !$0 { selection.wrappedValue = nil } }
        ), presenting: selection.wrappedValue) { item in
            Button("确认", role: .destructive) { _ = resources.submit(item.action) }
            Button("取消", role: .cancel) {}
        } message: { item in Text(item.explanation) }
    }
}

struct V2ConnectorsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let connection: V2Connection
    @State private var overview: V2.ConnectorOverview?
    @State private var notice: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text("按需连接，完全可选；一个不连也能完整使用团子。原始日程与邮件只留在你的本机宿主，绝不跨人复制。")
                        .font(Typo.sans(13))
                        .foregroundStyle(Palette.ink3)

                    if let notice {
                        Text(notice)
                            .font(Typo.sans(13))
                            .foregroundStyle(Palette.accent)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Palette.accent.opacity(0.1), in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                    }

                    if let overview {
                        if !overview.writeProposals.isEmpty {
                            VStack(alignment: .leading, spacing: 10) {
                                SectionTitle(text: "待确认的日程更新")
                                ForEach(overview.writeProposals) { proposal in
                                    VStack(alignment: .leading, spacing: 8) {
                                        Text(proposal.title).font(Typo.sans(14.5, weight: .medium)).foregroundStyle(Palette.ink)
                                        HStack(spacing: 12) {
                                            Button("确认写入日历") { Task { await respondProposal(proposal, action: "confirm") } }
                                                .font(Typo.sans(13, weight: .medium))
                                                .foregroundStyle(Palette.accent)
                                            Button("暂不写入") { Task { await respondProposal(proposal, action: "dismiss") } }
                                                .font(Typo.sans(13))
                                                .foregroundStyle(Palette.ink3)
                                        }
                                        .disabled(busy)
                                    }
                                    .padding(14)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(Palette.card, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                                }
                            }
                        }

                        if let mcpProposals = overview.mcpProposals, !mcpProposals.isEmpty {
                            VStack(alignment: .leading, spacing: 10) {
                                SectionTitle(text: "待确认的外部工具写入")
                                ForEach(mcpProposals) { proposal in
                                    VStack(alignment: .leading, spacing: 8) {
                                        Text("\(proposal.toolName) · \(proposal.summary)")
                                            .font(Typo.sans(14.5, weight: .medium))
                                            .foregroundStyle(Palette.ink)
                                        HStack(spacing: 12) {
                                            Button("确认执行") { Task { await respondMcpProposal(proposal, action: "confirm") } }
                                                .font(Typo.sans(13, weight: .medium))
                                                .foregroundStyle(Palette.accent)
                                            Button("取消") { Task { await respondMcpProposal(proposal, action: "dismiss") } }
                                                .font(Typo.sans(13))
                                                .foregroundStyle(Palette.ink3)
                                        }
                                        .disabled(busy)
                                    }
                                    .padding(14)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(Palette.card, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                                }
                            }
                        }

                        if !overview.accounts.isEmpty {
                            VStack(alignment: .leading, spacing: 10) {
                                SectionTitle(text: "已添加的连接")
                                ForEach(overview.accounts) { account in
                                    VStack(alignment: .leading, spacing: 10) {
                                        HStack {
                                            Text(account.displayName).font(Typo.sans(15, weight: .medium)).foregroundStyle(Palette.ink)
                                            Spacer()
                                            Menu {
                                                ForEach(V2.ConnectorVisibilityMode.allCases) { mode in
                                                    Button(mode.label) { Task { await updateMode(account, to: mode) } }
                                                }
                                            } label: {
                                                Text(account.visibilityMode.label)
                                                    .font(Typo.sans(12.5, weight: .medium))
                                                    .foregroundStyle(Palette.accent)
                                                    .padding(.horizontal, 10)
                                                    .padding(.vertical, 5)
                                                    .background(Palette.accent.opacity(0.12), in: Capsule())
                                            }
                                        }
                                        HStack(spacing: 16) {
                                            Button("立即同步") { Task { await sync(account) } }
                                                .font(Typo.sans(13)).foregroundStyle(Palette.ink2)
                                            Button("断开") { Task { await remove(account) } }
                                                .font(Typo.sans(13)).foregroundStyle(Palette.ink3)
                                        }
                                        .disabled(busy)
                                    }
                                    .padding(14)
                                    .background(Palette.card, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                                }
                            }
                        }

                        VStack(alignment: .leading, spacing: 10) {
                            SectionTitle(text: "可选连接目录")
                            ForEach(overview.catalog) { item in
                                HStack(alignment: .top, spacing: 12) {
                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack(spacing: 6) {
                                            Text(item.title).font(Typo.sans(14.5, weight: .medium)).foregroundStyle(Palette.ink)
                                            if item.stage != "available" {
                                                Text("后续开放")
                                                    .font(Typo.sans(11))
                                                    .foregroundStyle(Palette.ink3)
                                                    .padding(.horizontal, 7)
                                                    .padding(.vertical, 2)
                                                    .background(Palette.inset, in: Capsule())
                                            }
                                        }
                                        Text(item.description).font(Typo.sans(12.5)).foregroundStyle(Palette.ink3)
                                    }
                                    Spacer(minLength: 8)
                                    if item.stage == "available" {
                                        Button("添加") { Task { await add(item) } }
                                            .font(Typo.sans(13, weight: .medium))
                                            .foregroundStyle(Palette.accent)
                                            .disabled(busy)
                                    }
                                }
                                .padding(14)
                                .background(Palette.card, in: RoundedRectangle(cornerRadius: Metrics.radiusCard))
                            }
                        }
                    } else {
                        ProgressView("正在读取连接设置…")
                            .frame(maxWidth: .infinity, minHeight: 160)
                    }
                }
                .padding(20)
            }
            .background { PageBackground().ignoresSafeArea() }
            .navigationTitle("连接与工具")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .preferredColorScheme(.light)
        .task { await reload() }
    }

    private func reload() async {
        do {
            let client = try await connection.select()
            overview = try await client.connectors()
        } catch { notice = error.localizedDescription }
    }

    private func add(_ item: V2.ConnectorCatalogItem) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await connection.select()
            let scope: [String: Any] = item.kind == "apple_calendar" ? ["source_mode": "eventkit_bridge", "lookahead_days": 14] : [:]
            _ = try await client.createConnector(kind: item.kind, displayName: item.title, scopeConfig: scope, visibilityMode: .private)
            overview = try await client.connectors()
            notice = "已添加「\(item.title)」，默认仅自己可见。"
        } catch { notice = error.localizedDescription }
    }

    private func updateMode(_ account: V2.ConnectorAccount, to mode: V2.ConnectorVisibilityMode) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await connection.select()
            _ = try await client.updateConnector(id: account.id, visibilityMode: mode)
            overview = try await client.connectors()
            notice = mode == .private ? "已改为仅自己可见，并清除对端共享投影。" : "已切换为「\(mode.label)」。"
        } catch { notice = error.localizedDescription }
    }

    private func remove(_ account: V2.ConnectorAccount) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await connection.select()
            try await client.deleteConnector(id: account.id)
            overview = try await client.connectors()
            notice = "已断开「\(account.displayName)」。"
        } catch { notice = error.localizedDescription }
    }

    private func sync(_ account: V2.ConnectorAccount) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await connection.select()
            if account.kind == "apple_calendar" {
                let store = EKEventStore()
                let granted = try await store.requestFullAccessToEvents()
                guard granted else {
                    notice = "未获得系统日历权限，可在系统设置中开启。"
                    return
                }
                let now = Date()
                let predicate = store.predicateForEvents(
                    withStart: now.addingTimeInterval(-12 * 3600),
                    end: now.addingTimeInterval(14 * 86_400),
                    calendars: nil
                )
                let items: [V2.ConnectorIngestItem] = store.events(matching: predicate).compactMap { event in
                    guard let id = event.eventIdentifier, !id.isEmpty else { return nil }
                    let title = (event.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !title.isEmpty else { return nil }
                    return V2.ConnectorIngestItem(
                        externalId: id,
                        itemKind: "calendar_event",
                        title: String(title.prefix(400)),
                        bodyText: String((event.notes ?? "").prefix(2000)),
                        startAt: Int64(event.startDate.timeIntervalSince1970 * 1000),
                        endAt: Int64(event.endDate.timeIntervalSince1970 * 1000),
                        metadata: ["calendar_name": event.calendar.title],
                        deleted: event.status == .canceled
                    )
                }
                let count = try await client.ingestConnectorItems(id: account.id, items: items)
                notice = "已同步系统日历，更新 \(count) 条近期日程。"
            } else {
                try await client.syncConnector(id: account.id)
                notice = "已完成「\(account.displayName)」同步。"
            }
            overview = try await client.connectors()
        } catch { notice = error.localizedDescription }
    }

    private func respondProposal(_ proposal: V2.ConnectorWriteProposal, action: String) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await connection.select()
            let updated = try await client.respondConnectorWriteProposal(id: proposal.id, action: action)
            if action == "confirm", updated.status == "confirmed" {
                let store = EKEventStore()
                let granted = try await store.requestFullAccessToEvents()
                if granted {
                    let event = (updated.externalEventId.flatMap { store.event(withIdentifier: $0) }) ?? EKEvent(eventStore: store)
                    if event.calendar == nil { event.calendar = store.defaultCalendarForNewEvents }
                    event.title = updated.title
                    event.startDate = Date(timeIntervalSince1970: TimeInterval(updated.startsAt) / 1000)
                    event.endDate = Date(timeIntervalSince1970: TimeInterval(updated.endsAt) / 1000)
                    if !updated.notes.isEmpty { event.notes = updated.notes }
                    try store.save(event, span: .thisEvent, commit: true)
                    _ = try await client.markConnectorWriteProposalApplied(id: updated.id, externalEventID: event.eventIdentifier ?? UUID().uuidString)
                    notice = "已写入系统日历「\(proposal.title)」。"
                }
            }
            overview = try await client.connectors()
        } catch { notice = error.localizedDescription }
    }

    private func respondMcpProposal(_ proposal: V2.McpToolProposal, action: String) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await connection.select()
            let updated = try await client.respondMcpToolProposal(id: proposal.id, action: action)
            notice = updated.status == "applied"
                ? "已执行外部工具「\(proposal.toolName)」。"
                : "已取消「\(proposal.toolName)」。"
            overview = try await client.connectors()
        } catch { notice = error.localizedDescription }
    }
}
