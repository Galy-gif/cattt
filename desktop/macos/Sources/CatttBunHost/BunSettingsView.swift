import AppKit
import HostCore
import SwiftUI
import UniformTypeIdentifiers

struct BunSettingsView: View {
    let model: BunSettingsModel
    @State private var tab: Tab = .mac
    @State private var importing = false
    @State private var exporting = false
    @State private var document: DescriptorDocument?
    @State private var review: ImportedIdentity?
    @State private var revoking: Revocation?
    @State private var actionError: String?
    @State private var copied: String?
    @State private var clearCopiedTask: Task<Void, Never>?
    @State private var pairingCode = ""
    @State private var diagnostics = false

    private enum Tab { case mac, household }

    var body: some View {
        VStack(spacing: 0) {
            statusBar
            Divider()
            if let snapshot = model.snapshot {
                TabView(selection: $tab) {
                    Form { macSettings(snapshot) }
                        .formStyle(.grouped)
                        .tabItem { Label("Mac 同步", systemImage: "desktopcomputer") }
                        .tag(Tab.mac)
                    HouseholdSettingsView(model: model, snapshot: snapshot)
                        .tabItem { Label("家庭与手机", systemImage: "iphone") }
                        .tag(Tab.household)
                }
                .padding(.horizontal, 12)
                .padding(.top, 10)
            } else if model.ready && model.loadError == nil {
                ProgressView("正在读取共享设置…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView("共享设置暂时不可用", systemImage: "desktopcomputer",
                    description: Text(model.loadError ?? "请从菜单栏启动服务，等待宿主就绪。故障详情在开发数据目录的 logs/bun.log。"))
            }
        }
        .frame(minWidth: 620, minHeight: 480)
        .fileImporter(isPresented: $importing, allowedContentTypes: [.json]) { result in
            do {
                let url = try result.get()
                let access = url.startAccessingSecurityScopedResource()
                defer { if access { url.stopAccessingSecurityScopedResource() } }
                let file = try FileHandle(forReadingFrom: url)
                defer { try? file.close() }
                try importDescriptor(file.read(upToCount: PeerDescriptor.maxImportBytes + 1) ?? Data())
            } catch { actionError = error.localizedDescription }
        }
        .fileExporter(isPresented: $exporting, document: document, contentType: .json,
                      defaultFilename: "团子-Mac-结对描述符.json") { result in
            if case .failure(let error) = result { actionError = error.localizedDescription }
        }
        .sheet(item: $review) { imported in
            PeerApprovalView(remote: imported.descriptor, model: model)
        }
        .confirmationDialog("撤销这台 Mac 的信任？", isPresented: Binding(
            get: { revoking != nil }, set: { if !$0 { revoking = nil } }
        ), presenting: revoking) { revocation in
            Button("撤销信任", role: .destructive) {
                run { try await model.client.revokePeer(hostID: revocation.id) }
            }
        } message: { revocation in
            Text("这台 Mac 将停止与 \(revocation.address) 同步，已收到的数据和水位会保留。恢复同步需要双方重新批准并连接。")
        }
    }

    private var statusBar: some View {
        HStack(spacing: 10) {
            Image(systemName: model.ready ? "checkmark.circle.fill" : "circle.dotted")
                .foregroundStyle(model.ready ? Color.green : Color.secondary)
                .accessibilityHidden(true)
            Text(model.hostState.message).font(.callout)
            if model.busy { ProgressView().controlSize(.small).accessibilityLabel("正在更新设置") }
            Spacer()
            Button("打开开发数据目录") { NSWorkspace.shared.open(model.directory) }
                .controlSize(.small)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 11)
    }

    @ViewBuilder
    private func macSettings(_ snapshot: BunSettingsModel.Snapshot) -> some View {
        let local = snapshot.identity.descriptor
        Section("配对另一台 Mac") {
            if snapshot.family.isCreator && !snapshot.family.members.isEmpty {
                Text("让另一台 Mac 连接同一局域网，在它的「Mac 同步」输入匹配码。连上的 Mac 会保存这个家庭的共享记录。")
                    .foregroundStyle(.secondary)
                if let offer = model.pairingOffer {
                    TimelineView(.periodic(from: .now, by: 1)) { timeline in
                        if timeline.date.timeIntervalSince1970 * 1000 < Double(offer.expiresAt) {
                            LabeledContent("八位匹配码", value: offer.code).monospaced().textSelection(.enabled)
                            Text(model.pairingDiscovery.publicationFailed
                                 ? "自动发现暂不可用，请检查本地网络权限后重新生成匹配码。"
                                 : "匹配码只能使用一次。菜单栏宿主运行期间可关闭此窗口。")
                                .foregroundStyle(.secondary)
                            Text("剩余 \(max(0, Int(Double(offer.expiresAt) / 1000 - timeline.date.timeIntervalSince1970))) 秒")
                                .font(.caption).foregroundStyle(.secondary)
                            Button("复制匹配码") { copyText(offer.code); showCopied("已复制匹配码") }
                            if let copied { Text(copied).font(.caption).foregroundStyle(.secondary) }
                            Button("取消匹配码") { stopOffering() }
                        } else {
                            Text("匹配码已过期").foregroundStyle(.secondary)
                            Button("重新生成") { startOffering() }.disabled(model.busy)
                        }
                    }
                } else {
                    Button("生成匹配码") { startOffering() }.disabled(model.busy)
                }
            } else if snapshot.family.isCreator {
                TextField("八位匹配码", text: $pairingCode)
                    .monospaced()
                    .onSubmit { if codeIsValid && model.pairingProgress == nil { connectWithCode() } }
                Button("连接") { connectWithCode() }
                    .buttonStyle(.borderedProminent)
                    .disabled(!codeIsValid || model.busy || model.pairingProgress != nil)
            }
            if let pairingProgress = model.pairingProgress {
                ProgressView(pairingProgress).controlSize(.small)
                if pairingProgress == "正在寻找另一台 Mac" {
                    Button("取消寻找") { model.cancelPairing() }
                }
            } else if !snapshot.family.isCreator {
                if snapshot.waitingForFamily {
                    Text("两台 Mac 已连接，正在同步家庭。")
                } else {
                    Text("已加入「\(snapshot.family.household.name)」")
                    Button("去生成家庭邀请") { tab = .household }
                }
            }
            if let message = actionError ?? model.pairingError ?? model.loadError {
                Label(message, systemImage: "exclamationmark.circle").foregroundStyle(.red).textSelection(.enabled)
            }
        }
        Section("其他 Mac") {
            ForEach(snapshot.peers) { peer in peerRow(peer) }
            if snapshot.peers.isEmpty { Text("还没有连接其他 Mac").foregroundStyle(.secondary) }
        }
        DisclosureGroup("配对诊断", isExpanded: $diagnostics) {
            LabeledContent("家庭", value: snapshot.family.household.name)
            LabeledContent("同步地址", value: "\(local.address.host):\(local.address.port)")
                .textSelection(.enabled)
            FingerprintLine(label: "本机指纹", value: local.fingerprint)
            if let expiry = snapshot.identity.expiresAt {
                LabeledContent("证书有效期", value: expiry.formatted(date: .abbreviated, time: .shortened))
            }
            Text("交换描述符后，通过当面或电话等可信途径核对双方的完整指纹。")
                .foregroundStyle(.secondary)
            HStack {
                Button("导出描述符…") {
                    do {
                        document = DescriptorDocument(data: try local.exportJSON())
                        exporting = true
                    } catch { actionError = error.localizedDescription }
                }
                Button("复制描述符") {
                    do {
                        copyText(String(decoding: try local.exportJSON(), as: UTF8.self))
                        showCopied("已复制描述符")
                    } catch { actionError = error.localizedDescription }
                }
                Button("复制本机指纹") {
                    copyText(local.fingerprint)
                    showCopied("已复制本机指纹")
                }
                if let copied { Text(copied).font(.caption).foregroundStyle(.secondary) }
            }
            .disabled(model.loadError != nil || model.busy)
            HStack {
                Button("导入文件…") { importing = true }
                Button("从剪贴板导入…") {
                    do {
                        let value = (NSPasteboard.general.string(forType: .string) ?? "")
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !value.isEmpty else {
                            throw HostError("剪贴板里还没有 Mac 结对描述符，请先在另一台 Mac 上点击「复制描述符」。")
                        }
                        try importDescriptor(Data(value.utf8))
                    } catch { actionError = error.localizedDescription }
                }
            }
            .disabled(model.loadError != nil || model.busy)
        }
    }

    private var codeIsValid: Bool {
        pairingCode.uppercased().filter { !$0.isWhitespace && $0 != "-" }
            .range(of: #"^[0-9A-HJKMNP-TV-Z]{8}$"#, options: .regularExpression) != nil
    }

    private func startOffering() {
        actionError = nil
        Task {
            do { try await model.startOffering() }
            catch { actionError = error.localizedDescription }
        }
    }

    private func stopOffering() { model.stopOffering() }

    private func connectWithCode() {
        actionError = nil
        model.connectWithCode(pairingCode.uppercased().filter { !$0.isWhitespace && $0 != "-" })
        pairingCode = ""
    }

    private func peerRow(_ peer: BunPeer) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .firstTextBaseline) {
                Text(peer.displayName ?? "另一台 Mac").font(.headline)
                Spacer()
                Text(peer.sync.status.title).foregroundStyle(.secondary)
            }
            if let advice = peer.sync.status.recovery {
                Text(advice).font(.callout).foregroundStyle(.secondary)
            }
            if let latest = peer.sync.lastSuccessAt {
                Text("本次运行最后同步 \(displayTime(latest))").font(.caption).foregroundStyle(.secondary)
            } else if let attempted = peer.sync.lastAttemptAt {
                Text("最近尝试 \(displayTime(attempted))").font(.caption).foregroundStyle(.secondary)
            }
            DisclosureGroup("结对详情") {
                Text("\(peer.address.host):\(peer.address.port)").textSelection(.enabled)
            if let cursor = peer.sync.cursor {
                LabeledContent("已提交水位", value: "序号 \(cursor.sequence)")
                Text("世代 \(cursor.generation)")
                    .font(.system(.caption, design: .monospaced)).textSelection(.enabled)
            } else {
                Text("尚无已提交水位").font(.callout).foregroundStyle(.secondary)
            }

                VStack(alignment: .leading, spacing: 8) {
                    Text(peer.id).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    FingerprintLine(label: "对端指纹", value: peer.fingerprint)
                    if peer.access == "read_only" { Text("协议兼容模式 · 只读") }
                }
                .padding(.vertical, 6)
            }
            if peer.status != .revoked {
                HStack {
                    if peer.status == .paired {
                        Button(peer.sync.paused ? "恢复本机拉取" : "暂停本机拉取") {
                            run { _ = try await model.client.setPaused(!peer.sync.paused, hostID: peer.id) }
                        }
                        if peer.sync.paused {
                            Text("对方仍可从这台 Mac 拉取。").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Button("撤销信任…", role: .destructive) {
                        revoking = Revocation(id: peer.id, address: peer.address.host)
                    }
                }
                .disabled(model.loadError != nil || model.busy)
            }
        }
        .padding(.vertical, 4)
    }

    private func importDescriptor(_ data: Data) throws {
        let descriptor = try PeerDescriptor.importJSON(data)
        guard let local = model.snapshot?.identity.descriptor else { throw BunAdminError.unavailable }
        guard descriptor.hostID != local.hostID, descriptor.fingerprint != local.fingerprint else {
            throw HostError("这是本机的描述符，请导入另一台 Mac 导出的文件。")
        }
        actionError = nil
        review = ImportedIdentity(descriptor: descriptor)
    }

    private func showCopied(_ message: String) {
        copied = message
        clearCopiedTask?.cancel()
        clearCopiedTask = Task {
            try? await Task.sleep(for: .seconds(2.5))
            guard !Task.isCancelled else { return }
            copied = nil
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        actionError = nil
        Task {
            do { try await model.perform(work) }
            catch { actionError = error.localizedDescription }
        }
    }

    private struct ImportedIdentity: Identifiable {
        let descriptor: PeerDescriptor
        var id: String { descriptor.hostID }
    }

    private struct Revocation {
        let id: String
        let address: String
    }
}

private struct DescriptorDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }
    let data: Data

    init(data: Data) { self.data = data }

    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents else { throw BunAdminError.invalidDescriptor }
        self.data = data
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}

struct FingerprintLine: View {
    let label: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.callout)
            Text(value).font(.system(.callout, design: .monospaced))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

func copyText(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
}

func displayTime(_ milliseconds: Int64) -> String {
    Date(timeIntervalSince1970: Double(milliseconds) / 1_000)
        .formatted(date: .abbreviated, time: .shortened)
}
