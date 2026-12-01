import Darwin
import Foundation
import Observation

public struct MacDiscoveryCandidate: Codable, Equatable, Identifiable {
    public let id: String
    public let addresses: [PeerAddress]
}

// Bonjour callbacks stay on the main run loop. One instance owns one service browser.
@MainActor @Observable public final class MacPairingDiscovery: NSObject, @preconcurrency NetServiceBrowserDelegate, @preconcurrency NetServiceDelegate {
    nonisolated public static let serviceType = "_cattt-pair._tcp."
    nonisolated public static let peerServiceType = "_cattt-peer._tcp."
    private var publication: NetService?
    private var browser: NetServiceBrowser?
    private var services: [NetService] = []
    private var resolved: [String: [PeerAddress]] = [:]
    public private(set) var candidates: [MacDiscoveryCandidate] = []
    public private(set) var publicationFailed = false
    public private(set) var discoveryError: String?
    public private(set) var overflow = false

    public func publish(_ offer: MacPairingOffer) {
        publish(id: offer.id, port: offer.port, type: Self.serviceType, hosts: offer.hosts)
    }

    public func publish(id: String, port: UInt16, type: String, hosts: [String] = []) {
        if publication?.name == id && publication?.port == Int(port) { return }
        stopPublishing()
        publicationFailed = false
        let service = NetService(domain: "local.", type: type, name: id, port: Int32(port))
        service.delegate = self
        var record = ["v": Data("2".utf8)]
        if !hosts.isEmpty { record["hosts"] = Data(hosts.joined(separator: ",").utf8) }
        service.setTXTRecord(NetService.data(fromTXTRecord: record))
        publication = service
        service.publish(options: .noAutoRename)
    }

    public func stopPublishing() {
        publication?.stop()
        publication = nil
    }

    public func startBrowsing(type: String = MacPairingDiscovery.serviceType) {
        guard browser == nil else { return }
        discoveryError = nil
        overflow = false
        let browser = NetServiceBrowser()
        self.browser = browser
        browser.delegate = self
        browser.searchForServices(ofType: type, inDomain: "local.")
    }

    public func stopBrowsing() {
        browser?.stop()
        browser = nil
        services.forEach { $0.stop() }
        services = []
        resolved = [:]
        candidates = []
    }

    private func updateCandidates() {
        candidates = resolved.keys.sorted().compactMap { id in
            guard let addresses = resolved[id], !addresses.isEmpty else { return nil }
            return MacDiscoveryCandidate(id: id, addresses: addresses)
        }
    }

    public func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        guard browser === self.browser, service.name != publication?.name, !services.contains(service) else { return }
        guard services.count < 8 else { overflow = true; return }
        services.append(service)
        service.delegate = self
        service.resolve(withTimeout: 10)
        service.startMonitoring()
    }

    public func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        guard browser === self.browser else { return }
        services.removeAll { $0 == service }
        resolved.removeValue(forKey: service.name)
        service.stop()
        updateCandidates()
    }

    public func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
        guard browser === self.browser else { return }
        discoveryError = "暂时无法搜索本地网络，请检查系统设置中的本地网络权限后重试。"
        stopBrowsing()
    }

    public func netService(_ sender: NetService, didUpdateTXTRecord data: Data) {
        netServiceDidResolveAddress(sender)
    }

    public func netServiceDidResolveAddress(_ sender: NetService) {
        guard services.contains(sender), let port = UInt16(exactly: sender.port), port > 0 else { return }
        var addresses: [PeerAddress] = []
        func add(_ host: String) {
            let candidate = PeerAddress(host: host, port: port)
            if candidate.isValid && !addresses.contains(candidate) { addresses.append(candidate) }
        }
        // The local hostname is resolved on each connection, including DHCP address changes.
        if let name = sender.hostName { add(name.trimmingCharacters(in: CharacterSet(charactersIn: "."))) }
        for bytes in sender.addresses ?? [] {
            bytes.withUnsafeBytes { raw in
                guard let pointer = raw.baseAddress, bytes.count >= MemoryLayout<sockaddr>.size else { return }
                var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(pointer.assumingMemoryBound(to: sockaddr.self), socklen_t(bytes.count),
                               &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                    add(String(cString: host))
                }
            }
        }
        if let data = sender.txtRecordData() {
            for host in Self.advertisedHosts(in: data) { add(host) }
        }
        resolved[sender.name] = Array(addresses.prefix(16))
        updateCandidates()
    }

    // Empty DNS-SD TXT values can bridge as NSNull in Foundation's [String: Data]
    // dictionary. Parse the length-prefixed wire data so a nearby service cannot crash us.
    static func advertisedHosts(in data: Data) -> [String] {
        let bytes = Array(data)
        var offset = 0
        while offset < bytes.count {
            let length = Int(bytes[offset])
            offset += 1
            guard offset + length <= bytes.count else { return [] }
            let entry = bytes[offset..<(offset + length)].split(separator: 61, maxSplits: 1, omittingEmptySubsequences: false)
            offset += length
            guard entry.count == 2, let key = String(bytes: entry[0], encoding: .utf8),
                  key == "hosts" || key == "ipv4", let value = String(bytes: entry[1], encoding: .utf8) else { continue }
            return value.split(separator: ",").prefix(8).map(String.init)
        }
        return []
    }

    public func netService(_ sender: NetService, didNotPublish errorDict: [String: NSNumber]) {
        if sender === publication { publicationFailed = true }
    }
}
