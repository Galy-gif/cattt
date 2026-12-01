import CryptoKit
import Foundation
import HostCore
import Observation
import Network

@MainActor @Observable final class BunSettingsModel {
    struct Snapshot {
        let identity: BunPeerIdentity
        let peers: [BunPeer]
        let family: BunMemberState
        let invites: [BunOpenInvite]

        var waitingForFamily: Bool {
            !family.isCreator && (family.syncReady == false || family.members.isEmpty ||
                !peers.contains { $0.id == family.household.originHostID && $0.sync.cursor != nil })
        }
    }

    let client: BunAdminClient
    let directory: URL
    private(set) var hostState: BunHost.State = .starting
    private(set) var snapshot: Snapshot?
    private(set) var loadError: String?
    private(set) var busy = false
    private var revision = 0
    private let networkMonitor = NWPathMonitor()
    let pairingDiscovery = MacPairingDiscovery()
    let peerDiscovery = MacPairingDiscovery()
    private(set) var pairingOffer: MacPairingOffer?
    var pairingProgress: String?
    var pairingError: String?
    private var backgroundTask: Task<Void, Never>?
    private var pairingTask: Task<Void, Never>?
    private var lastAddressCheck: [String: Date] = [:]
    private var lastCandidates: [String: [PeerAddress]] = [:]

    func startOffering() async throws {
        let offer = try await perform { try await client.macPairingOffer() }
        pairingOffer = offer
        pairingDiscovery.publish(offer)
    }

    func stopOffering() {
        pairingDiscovery.stopPublishing()
        guard let offer = pairingOffer else { return }
        pairingOffer = nil
        Task { try? await client.cancelMacPairing(id: offer.id) }
    }

    func cancelPairing() {
        pairingTask?.cancel()
        pairingProgress = nil
    }

    func connectWithCode(_ code: String) {
        guard pairingTask == nil else { return }
        pairingError = nil
        pairingProgress = "正在寻找另一台 Mac"
        pairingTask = Task {
            defer { pairingTask = nil; pairingProgress = nil }
            do {
                pairingDiscovery.startBrowsing()
                let deadline = Date().addingTimeInterval(15)
                var attempted = Set<String>()
                var lastError: Error = HostError("暂时没找到另一台 Mac，请确认它已生成匹配码，并连接到同一局域网。")
                while Date() < deadline {
                    try Task.checkCancellation()
                    if let error = pairingDiscovery.discoveryError { throw HostError(error) }
                    guard !pairingDiscovery.overflow else { throw HostError("附近正在配对的电脑较多，请稍后重试。") }
                    try await Task.sleep(for: .seconds(1))
                    let candidates = pairingDiscovery.candidates.filter { !attempted.contains($0.id) }
                    if candidates.isEmpty { continue }
                    attempted.formUnion(candidates.map(\.id))
                    pairingProgress = "正在连接"
                    do {
                        _ = try await perform { try await client.connectMac(code: code, candidates: candidates) }
                        return
                    } catch BunAdminError.response(let status, let kind)
                        where kind == "mac_pairing_code_invalid" || kind == "mac_pairing_unreachable" {
                        lastError = BunAdminError.response(status, kind)
                        pairingProgress = "正在寻找另一台 Mac"
                    }
                }
                throw lastError
            } catch is CancellationError {
            } catch { pairingError = error.localizedDescription }
        }
    }

    private func maintainDiscovery() async {
        guard ready, !Task.isCancelled, let snapshot else { return }
        if let offer = pairingOffer, Double(offer.expiresAt) <= Date().timeIntervalSince1970 * 1000
            || snapshot.peers.contains(where: { $0.status == .paired }) {
            stopOffering()
        }
        let identity = snapshot.identity.descriptor
        let localID = SHA256.hash(data: Data(identity.hostID.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
        peerDiscovery.publish(id: localID, port: identity.address.port, type: MacPairingDiscovery.peerServiceType)
        peerDiscovery.startBrowsing(type: MacPairingDiscovery.peerServiceType)
        if snapshot.family.isCreator && snapshot.family.members.isEmpty { pairingDiscovery.startBrowsing() }
        for peer in snapshot.peers where peer.status != .revoked {
            let id = SHA256.hash(data: Data(peer.id.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
            let discovered = peerDiscovery.candidates.first { $0.id == id }?.addresses ?? []
            let changed = lastCandidates[peer.id] != discovered
            guard changed || Date().timeIntervalSince(lastAddressCheck[peer.id] ?? .distantPast) >= 30 else { continue }
            lastCandidates[peer.id] = discovered
            lastAddressCheck[peer.id] = Date()
            var addresses = discovered
            if !addresses.contains(peer.address) { addresses.append(peer.address) }
            for address in addresses {
                guard !Task.isCancelled else { return }
                do { try await client.refreshPeerAddress(hostID: peer.id, address: address); break }
                catch { continue }
            }
        }
    }

    init(client: BunAdminClient, directory: URL) {
        self.client = client
        self.directory = directory
        networkMonitor.pathUpdateHandler = { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.lastAddressCheck = [:]
                self.lastCandidates = [:]
                self.peerDiscovery.stopBrowsing()
                self.pairingDiscovery.stopBrowsing()
                if self.ready {
                    self.peerDiscovery.startBrowsing(type: MacPairingDiscovery.peerServiceType)
                    self.pairingDiscovery.startBrowsing()
                }
            }
        }
        networkMonitor.start(queue: DispatchQueue(label: "app.cattt.peer-network"))
    }

    var ready: Bool { hostState == .ready }

    func updateHostState(_ state: BunHost.State) {
        guard hostState != state else { return }
        hostState = state
        revision += 1
        backgroundTask?.cancel()
        backgroundTask = nil
        if ready {
            backgroundTask = Task { await poll() }
        } else {
            cancelPairing()
            stopOffering()
            pairingDiscovery.stopBrowsing()
            peerDiscovery.stopPublishing()
            peerDiscovery.stopBrowsing()
            snapshot = nil
            loadError = nil
        }
    }

    func poll() async {
        while !Task.isCancelled && ready {
            if !busy && pairingTask == nil {
                try? await client.resumeMacPairing()
                await refresh()
                await maintainDiscovery()
            }
            do { try await Task.sleep(for: .seconds(3)) }
            catch { return }
        }
    }

    func perform<Value>(_ operation: () async throws -> Value) async throws -> Value {
        guard ready, !busy else { throw BunAdminError.unavailable }
        revision += 1
        busy = true
        defer { busy = false }
        do {
            let value = try await operation()
            await refresh()
            return value
        } catch {
            await refresh()
            throw error
        }
    }

    private func refresh() async {
        guard ready else { return }
        let requestedRevision = revision
        do {
            async let identity = client.identity()
            async let peers = client.peers()
            async let family = client.members()
            async let invites = client.openInvites()
            let value = try await Snapshot(identity: identity, peers: peers, family: family, invites: invites)
            guard !Task.isCancelled, revision == requestedRevision else { return }
            guard value.identity.descriptor.hostID == value.family.hostID,
                  value.identity.descriptor.householdID == value.family.household.id else {
                throw BunAdminError.invalidResponse
            }
            loadError = nil
            snapshot = value
            if value.peers.contains(where: { $0.status == .paired }) { pairingError = nil }
        } catch {
            guard !Task.isCancelled, revision == requestedRevision else { return }
            loadError = error.localizedDescription
        }
    }
}
