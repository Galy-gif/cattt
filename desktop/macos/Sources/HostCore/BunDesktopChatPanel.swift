import AppKit
import SwiftUI

@MainActor
struct BunDesktopChatPanel: View {
    @ObservedObject var chat: DesktopV2Chat
    @State private var name = ""
    @State private var showsConnectors = false
    let ready: Bool
    let status: String

    init(chat: DesktopV2Chat, ready: Bool, status: String) {
        self.chat = chat
        self.ready = ready
        self.status = status
    }

    var body: some View {
        VStack(spacing: 0) {
            if ready, let me = chat.identity {
                HStack {
                    Text(me.member.displayName)
                        .font(.headline)
                        .foregroundStyle(CompanionPalette.ink)
                        .accessibilityIdentifier("desktop-chat-member")
                    Spacer()
                    if let error = chat.error {
                        Text(error).font(.caption).foregroundStyle(CompanionPalette.accent)
                    }
                    Button {
                        showsConnectors = true
                        Task { await chat.refreshConnectors() }
                    } label: {
                        Label("连接与工具", systemImage: "square.grid.2x2")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(CompanionPalette.secondary)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(CompanionPalette.page, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .help("管理可选的日历、邮箱与外部工具连接")
                    .accessibilityIdentifier("desktop-connectors-button")
                }
                .padding(.horizontal, 18)
                .padding(.top, 15)
                .sheet(isPresented: $showsConnectors) {
                    DesktopConnectorsSheet(chat: chat)
                }
                Picker("会话", selection: $chat.selected) {
                    ForEach(chat.conversations) { Text($0.title).tag($0.id) }
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .padding(12)
                if let conversation = chat.conversations.first(where: { $0.id == chat.selected }) {
                    DesktopV2ConversationView(chat: chat, conversation: conversation)
                        .id(conversation.id)
                } else {
                    Text("正在等候聊天同步…")
                        .foregroundStyle(CompanionPalette.secondary)
                        .frame(maxHeight: .infinity)
                }
            } else if ready, let enrollment = chat.enrollment {
                enrollmentForm(enrollment)
            } else {
                VStack(spacing: 10) {
                    if chat.error == nil && (ready || status.hasPrefix("正在")) { ProgressView() }
                    Text(ready ? chat.error ?? "正在连接本机服务…" : status)
                        .foregroundStyle(CompanionPalette.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CompanionPalette.panel)
    }

    private func enrollmentForm(_ enrollment: DesktopV2Enrollment.Status) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("连接这台 Mac 的聊天")
                .font(.headline)
                .foregroundStyle(CompanionPalette.ink)
            if let error = chat.error {
                Text(error).foregroundStyle(CompanionPalette.accent)
            }
            if !enrollment.has_members {
                Text("填写你的名字，创建第一位成员。")
                    .foregroundStyle(CompanionPalette.secondary)
                let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
                let canSubmit = !trimmed.isEmpty && trimmed.utf16.count <= 100
                TextField("你的名字", text: $name)
                    .onSubmit {
                        guard canSubmit else { return }
                        Task { await chat.approve(newName: trimmed) }
                    }
                    .accessibilityIdentifier("desktop-chat-enrollment-name")
                Button("创建成员并连接") { Task { await chat.approve(newName: trimmed) } }
                    .buttonStyle(.borderedProminent)
                    .tint(CompanionPalette.accent)
                    .disabled(!canSubmit)
                    .accessibilityIdentifier("desktop-chat-enrollment-submit")
            } else if enrollment.local_members.isEmpty {
                Button("刷新成员") { chat.refreshEnrollment() }
            } else {
                Text("请选择你在这台 Mac 上的成员身份。")
                    .foregroundStyle(CompanionPalette.secondary)
                ForEach(enrollment.local_members) { member in
                    Button("以\(member.displayName)的身份连接") {
                        Task { await chat.approve(memberID: member.id) }
                    }
                }
            }
            if chat.busy { ProgressView().controlSize(.small) }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .disabled(chat.busy)
    }
}

private struct DesktopV2ConversationView: View {
    @ObservedObject var chat: DesktopV2Chat
    let conversation: V2.Conversation
    @State private var loadingEarlier = false
    @State private var browsingHistory = false
    @State private var jumpToBottomTrigger = 0

    private var id: String { conversation.id }
    private var messages: [V2.Message] { chat.history[id] ?? [] }
    private var queued: [DesktopV2Journal.Pending] { chat.pending.filter { $0.conversationID == id } }
    private var active: DesktopV2Chat.Active? { chat.active[id] }
    private var latestMine: V2.Message? { messages.last(where: chat.isMine) }

    var body: some View {
        VStack(spacing: 0) {
            Divider()
            transcript
            Divider()
            if let issue = chat.issues[id] {
                HStack(spacing: 8) {
                    Text(issue).font(.caption)
                        .foregroundStyle(CompanionPalette.accent)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                        chat.clearIssue(id)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(CompanionPalette.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("关闭提示")
                    .help("关闭提示")
                }
                .padding([.horizontal, .top], 10)
            }
            composer
        }
    }

    private var transcript: some View {
        ScrollViewReader { scroll in
            ZStack(alignment: .bottomTrailing) {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if chat.earlier[id] == true {
                            Button {
                                browsingHistory = true
                                let anchor = messages.first?.id
                                Task {
                                    loadingEarlier = true
                                    await chat.loadEarlier(id)
                                    if let anchor { scroll.scrollTo(anchor, anchor: .top) }
                                    loadingEarlier = false
                                }
                            } label: {
                                HStack(spacing: 6) {
                                    if loadingEarlier { ProgressView().controlSize(.small) }
                                    Text(loadingEarlier ? "正在加载…" : "加载更早的对话")
                                }
                            }
                            .disabled(loadingEarlier)
                            .frame(maxWidth: .infinity)
                        }
                        if chat.history[id] == nil {
                            ProgressView("正在读取聊天记录…").frame(maxWidth: .infinity, minHeight: 120)
                        } else if messages.isEmpty, queued.isEmpty, active == nil {
                            VStack(spacing: 8) {
                                Text(conversation.kind == .group ? "我们仨的聊天，从这里开始" : "有些话，想单独和团子说")
                                    .font(.headline).foregroundStyle(CompanionPalette.ink)
                                Text(conversation.kind == .group ? "你、TA 和团子，都在这里。" : "说说今天的小事，也可以只是打个招呼。")
                                    .font(.callout).foregroundStyle(CompanionPalette.secondary)
                            }
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity, minHeight: 120)
                        }
                        ForEach(messages) { message in
                            DesktopV2Bubble(author: chat.authorName(message.author), text: message.text,
                                            mine: chat.isMine(message), note: messageNote(message))
                                .contextMenu {
                                    Button("复制内容") {
                                        NSPasteboard.general.clearContents()
                                        NSPasteboard.general.setString(message.text, forType: .string)
                                    }
                                    if conversation.kind == .direct, chat.isMine(message) {
                                        let target: V2.Visibility = message.visibility == .shared ? .private : .shared
                                        Button(target == .private ? "改为仅自己可见" : "改为可互通") {
                                            Task { await chat.updateMessageVisibility(message, to: target) }
                                        }
                                    }
                                    if message.author.kind == .member, active == nil, chat.mayControl(conversation) {
                                        Button("请团子重答") { Task { await chat.reply(message) } }
                                            .disabled(chat.replying.contains(id))
                                    }
                                }
                                .id(message.id)
                        }
                        ForEach(queued) { entry in
                            if !messages.contains(where: { chat.isMine($0) && $0.clientMessageId == entry.id }) {
                                DesktopV2Bubble(author: chat.identity?.member.displayName ?? "我", text: entry.text, mine: true,
                                                note: entry.receiptID == nil ? "正在发送…" : "已收到转交请求，等待送达")
                            }
                        }
                        if let active, !messages.contains(where: {
                            $0.author.kind == .cat && $0.turnId == active.turn.id
                        }) {
                            DesktopV2Bubble(author: "团子", text: active.stream.text, mine: false,
                                            note: active.reconnecting ? "正在恢复回复…" : (active.stream.text.isEmpty ? "团子正在想…" : nil))
                        }
                        Color.clear.frame(height: 1).id("desktop-chat-bottom")
                    }
                    .padding(16)
                }
                .defaultScrollAnchor(.bottom)
                .onChange(of: messages.last?.id) { _, _ in
                    if !browsingHistory { scroll.scrollTo("desktop-chat-bottom", anchor: .bottom) }
                }
                .onChange(of: queued.last?.id) { _, _ in
                    browsingHistory = false
                    scroll.scrollTo("desktop-chat-bottom", anchor: .bottom)
                }
                .onChange(of: active?.stream.text) { _, _ in
                    if !browsingHistory { scroll.scrollTo("desktop-chat-bottom", anchor: .bottom) }
                }
                .onChange(of: jumpToBottomTrigger) { _, _ in
                    withAnimation(.easeOut(duration: 0.2)) {
                        scroll.scrollTo("desktop-chat-bottom", anchor: .bottom)
                    }
                }

                if browsingHistory {
                    Button {
                        browsingHistory = false
                        jumpToBottomTrigger += 1
                    } label: {
                        Label("回到最新", systemImage: "arrow.down")
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(.regularMaterial, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .padding(12)
                }
            }
        }
    }

    private var composer: some View {
        let draft = Binding<String>(get: { chat.drafts[id, default: ""] }, set: { chat.drafts[id] = $0 })
        let text = draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: 7) {
            if conversation.kind == .direct, let proposal = chat.bridgeProposals.first {
                VStack(alignment: .leading, spacing: 6) {
                    Text("要我悄悄跟 TA 提一句吗？")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CompanionPalette.ink)
                    Text(proposal.draftSummary)
                        .font(.caption)
                        .foregroundStyle(CompanionPalette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 8) {
                        Button("悄悄提一句") {
                            Task { await chat.respondBridgeProposal(proposal, action: "confirm") }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(CompanionPalette.accent)
                        Button("先不用") {
                            Task { await chat.respondBridgeProposal(proposal, action: "dismiss") }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(CompanionPalette.page, in: RoundedRectangle(cornerRadius: 10))
                .accessibilityIdentifier("desktop-bridge-proposal")
            }
            if conversation.kind == .direct {
                HStack(spacing: 8) {
                    Button {
                        chat.toggleDirectVisibility()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: chat.directVisibility == .shared ? "sparkles" : "lock.fill")
                                .font(.caption2.weight(.semibold))
                            Text(chat.directVisibility == .shared ? "可互通" : "仅自己")
                                .font(.caption.weight(.medium))
                        }
                        .foregroundStyle(chat.directVisibility == .shared ? CompanionPalette.accent : CompanionPalette.secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(
                            chat.directVisibility == .shared
                                ? CompanionPalette.accent.opacity(0.14)
                                : CompanionPalette.page,
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("desktop-visibility-toggle")
                    Text(chat.directVisibility == .shared ? "团子可带入双方共享与轻桥接" : "仅留在你和团子的私密记忆")
                        .font(.caption)
                        .foregroundStyle(CompanionPalette.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
            }
            if let latestMine, active == nil, chat.mayControl(conversation) {
                Button("让团子再回答一次") { Task { await chat.reply(latestMine) } }
                    .buttonStyle(.plain)
                    .foregroundStyle(CompanionPalette.accent)
                    .font(.caption)
                    .disabled(chat.replying.contains(id))
                    .accessibilityIdentifier("desktop-chat-reply")
            }
            if text.utf16.count >= 3600 {
                HStack(alignment: .firstTextBaseline) {
                    Text(text.utf16.count > 4000 ? "内容较长，请分成几条发送" : "快到单条消息的长度上限了")
                    Spacer(minLength: 8)
                    Text("\(text.utf16.count) / 4000").monospacedDigit().fixedSize()
                }
                .font(.caption)
                .foregroundStyle(text.utf16.count > 4000 ? CompanionPalette.accent : CompanionPalette.secondary)
                .accessibilityElement(children: .combine)
            }
            HStack(alignment: .bottom, spacing: 10) {
                TextField(conversation.kind == .group ? "和大家说点什么…（⌘↩ 发送）" : "和团子说点什么…（⌘↩ 发送）", text: draft, axis: .vertical)
                    .textFieldStyle(.plain)
                    .lineLimit(1...5)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(CompanionPalette.page, in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityIdentifier("desktop-chat-input")
                if let active, active.stream.terminal == nil, chat.mayControl(conversation) {
                    composerButton("停止回复", symbol: "stop.fill") { Task { await chat.stop(id) } }
                        .disabled(active.stopping)
                        .accessibilityIdentifier("desktop-chat-stop")
                }
                composerButton(conversation.kind == .group ? "发送到我们仨（⌘↩）" : "发送给团子（⌘↩）", symbol: "arrow.up") {
                    browsingHistory = false
                    chat.send(id)
                }
                    .disabled(text.isEmpty || text.utf16.count > 4000)
                    .keyboardShortcut(.return, modifiers: .command)
                    .accessibilityIdentifier("desktop-chat-send")
            }
        }
        .padding(12)
    }

    private func composerButton(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .labelStyle(.iconOnly)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 34, height: 34)
                .background(CompanionPalette.accent, in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .help(title)
    }

    private func messageNote(_ message: V2.Message) -> String? {
        var parts: [String] = []
        if message.status == "stopped" { parts.append("已停止") }
        if conversation.kind == .direct, chat.isMine(message), let visibility = message.visibility {
            parts.append(visibility == .shared ? "可互通" : "仅自己")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

private struct DesktopV2Bubble: View {
    let author: String
    let text: String
    let mine: Bool
    let note: String?

    var body: some View {
        HStack {
            if mine { Spacer(minLength: 20) }
            VStack(alignment: .leading, spacing: 5) {
                Text(author).font(.caption.weight(.semibold)).foregroundStyle(CompanionPalette.secondary)
                if !text.isEmpty {
                    Text(text).textSelection(.enabled)
                        .foregroundStyle(CompanionPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let note { Text(note).font(.caption).foregroundStyle(CompanionPalette.secondary) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 13)
            .padding(.vertical, 10)
            .background(mine ? CompanionPalette.userBubble : CompanionPalette.page, in: RoundedRectangle(cornerRadius: 14))
            if !mine { Spacer(minLength: 20) }
        }
    }
}

private struct DesktopConnectorsSheet: View {
    @ObservedObject var chat: DesktopV2Chat
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("连接与工具")
                        .font(.headline)
                        .foregroundStyle(CompanionPalette.ink)
                    Text("按需连接，完全可选；一个不连也能完整使用团子。")
                        .font(.caption)
                        .foregroundStyle(CompanionPalette.secondary)
                }
                Spacer()
                Button("完成") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(16)
            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let notice = chat.connectorNotice {
                        Text(notice)
                            .font(.caption)
                            .foregroundStyle(CompanionPalette.accent)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(CompanionPalette.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                    }

                    if let overview = chat.connectorOverview {
                        if !overview.writeProposals.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("待确认的日程更新")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CompanionPalette.ink)
                                ForEach(overview.writeProposals) { proposal in
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text(proposal.title).font(.callout.weight(.medium)).foregroundStyle(CompanionPalette.ink)
                                        HStack(spacing: 8) {
                                            Button("确认写入日历") {
                                                Task { await chat.respondConnectorWriteProposal(proposal, action: "confirm") }
                                            }
                                            .buttonStyle(.borderedProminent)
                                            .controlSize(.small)
                                            .tint(CompanionPalette.accent)
                                            Button("暂不写入") {
                                                Task { await chat.respondConnectorWriteProposal(proposal, action: "dismiss") }
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                        }
                                    }
                                    .padding(10)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(CompanionPalette.page, in: RoundedRectangle(cornerRadius: 10))
                                }
                            }
                        }

                        if let mcpProposals = overview.mcpProposals, !mcpProposals.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("待确认的外部工具写入")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CompanionPalette.ink)
                                ForEach(mcpProposals) { proposal in
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text("\(proposal.toolName) · \(proposal.summary)")
                                            .font(.callout.weight(.medium))
                                            .foregroundStyle(CompanionPalette.ink)
                                        HStack(spacing: 8) {
                                            Button("确认执行") {
                                                Task { await chat.respondMcpToolProposal(proposal, action: "confirm") }
                                            }
                                            .buttonStyle(.borderedProminent)
                                            .controlSize(.small)
                                            .tint(CompanionPalette.accent)
                                            Button("取消") {
                                                Task { await chat.respondMcpToolProposal(proposal, action: "dismiss") }
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                        }
                                    }
                                    .padding(10)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(CompanionPalette.page, in: RoundedRectangle(cornerRadius: 10))
                                }
                            }
                        }

                        if !overview.accounts.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("已添加的连接")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CompanionPalette.ink)
                                ForEach(overview.accounts) { account in
                                    VStack(alignment: .leading, spacing: 8) {
                                        HStack {
                                            Text(account.displayName)
                                                .font(.callout.weight(.semibold))
                                                .foregroundStyle(CompanionPalette.ink)
                                            Spacer()
                                            Text(account.visibilityMode.label)
                                                .font(.caption)
                                                .foregroundStyle(CompanionPalette.accent)
                                        }
                                        HStack(spacing: 8) {
                                            Picker("可见范围", selection: Binding(
                                                get: { account.visibilityMode },
                                                set: { mode in Task { await chat.updateConnectorVisibility(account, to: mode) } }
                                            )) {
                                                ForEach(V2.ConnectorVisibilityMode.allCases) { mode in
                                                    Text(mode.label).tag(mode)
                                                }
                                            }
                                            .labelsHidden()
                                            .pickerStyle(.menu)
                                            .frame(maxWidth: 140)

                                            Button("立即同步") {
                                                Task { await chat.syncConnector(account) }
                                            }
                                            .controlSize(.small)
                                            .disabled(chat.connectorBusy)

                                            Spacer()
                                            Button("断开", role: .destructive) {
                                                Task { await chat.removeConnector(account) }
                                            }
                                            .controlSize(.small)
                                            .disabled(chat.connectorBusy)
                                        }
                                    }
                                    .padding(12)
                                    .background(CompanionPalette.page, in: RoundedRectangle(cornerRadius: 12))
                                }
                            }
                        }

                        VStack(alignment: .leading, spacing: 8) {
                            Text("可选连接目录")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(CompanionPalette.ink)
                            ForEach(overview.catalog) { item in
                                HStack(alignment: .top, spacing: 10) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack(spacing: 6) {
                                            Text(item.title)
                                                .font(.callout.weight(.medium))
                                                .foregroundStyle(CompanionPalette.ink)
                                            if item.stage != "available" {
                                                Text("后续开放")
                                                    .font(.caption2)
                                                    .foregroundStyle(CompanionPalette.secondary)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(CompanionPalette.panel, in: Capsule())
                                            }
                                        }
                                        Text(item.description)
                                            .font(.caption)
                                            .foregroundStyle(CompanionPalette.secondary)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    Spacer(minLength: 8)
                                    if item.stage == "available" {
                                        Button("添加") {
                                            Task { await chat.enableConnector(kind: item.kind, displayName: item.title) }
                                        }
                                        .controlSize(.small)
                                        .disabled(chat.connectorBusy)
                                    }
                                }
                                .padding(12)
                                .background(CompanionPalette.page, in: RoundedRectangle(cornerRadius: 12))
                            }
                        }
                    } else {
                        ProgressView("正在读取连接设置…")
                            .frame(maxWidth: .infinity, minHeight: 160)
                    }
                }
                .padding(16)
            }
        }
        .frame(width: 480, height: 520)
        .background(CompanionPalette.panel)
        .task { await chat.refreshConnectors() }
    }
}
