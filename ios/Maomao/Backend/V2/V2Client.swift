import Foundation

struct V2Client {
    let baseURL: URL
    let token: String
    let session: URLSession

    func request(_ method: String, _ path: String, query: [URLQueryItem] = [], body: [String: Any]? = nil) throws -> URLRequest {
        var parts = URLComponents(url: baseURL.appending(path: "v2/" + path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { parts.queryItems = query }
        var request = URLRequest(url: parts.url!)
        request.httpMethod = method
        if !token.isEmpty { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }
    func validate(_ response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200...299).contains(http.statusCode) else {
            let envelope = try? V2.decoder.decode(V2.ErrorEnvelope.self, from: data)
            throw V2.APIError(code: envelope?.error.code ?? "http_\(http.statusCode)")
        }
    }
    func json<T: Decodable>(_ type: T.Type, _ request: URLRequest) async throws -> T {
        let (data, response) = try await session.data(for: request)
        try validate(response, data: data)
        return try V2.decoder.decode(type, from: data)
    }
    func pair(code: String, deviceName: String) async throws -> V2.PairResult {
        try await json(V2.PairResult.self, request("POST", "pair", body: ["code": code, "device_name": deviceName]))
    }
    func me() async throws -> V2.Me { try await json(V2.Me.self, request("GET", "me")) }
    func members() async throws -> [V2.Member] {
        struct Result: Decodable { let members: [V2.Member] }
        return try await json(Result.self, request("GET", "members")).members
    }
    func conversations() async throws -> [V2.Conversation] {
        struct Result: Decodable { let conversations: [V2.Conversation] }
        return try await json(Result.self, request("GET", "conversations")).conversations
    }
    func conversation(_ id: String) async throws -> V2.Conversation {
        try await json(V2.Conversation.self, request("GET", "conversations/\(id)"))
    }
    func messages(_ id: String, before: String? = nil, after: String? = nil, limit: Int = 50) async throws -> V2.MessagesPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: before)) }
        if let after { query.append(URLQueryItem(name: "after", value: after)) }
        return try await json(V2.MessagesPage.self, request("GET", "conversations/\(id)/messages", query: query))
    }
    func send(conversation: String, key: String, text: String, visibility: V2.Visibility? = nil) async throws -> V2.SendResult {
        var body: [String: Any] = ["client_message_id": key, "text": text]
        if let visibility { body["visibility"] = visibility.rawValue }
        let req = try request("POST", "conversations/\(conversation)/messages", body: body)
        return try await sendResult(req, conversation: conversation, key: key, receipt: nil, homeHostID: nil)
    }
    func visibilityPreference() async throws -> V2.VisibilityPreference {
        try await json(V2.VisibilityPreference.self, request("GET", "visibility-preferences"))
    }
    func setVisibilityPreference(_ visibility: V2.Visibility) async throws -> V2.VisibilityPreference {
        try await json(V2.VisibilityPreference.self, request("PATCH", "visibility-preferences",
                                                             body: ["default_direct_visibility": visibility.rawValue]))
    }
    func setMessageVisibility(id: String, visibility: V2.Visibility) async throws -> V2.Message {
        struct Result: Decodable { let message: V2.Message }
        return try await json(Result.self, request("PATCH", "messages/\(id)/visibility",
                                                   body: ["visibility": visibility.rawValue])).message
    }
    func bridgeProposals() async throws -> [V2.BridgeProposal] {
        struct Result: Decodable { let proposals: [V2.BridgeProposal] }
        return try await json(Result.self, request("GET", "bridge/proposals")).proposals
    }
    func respondBridgeProposal(id: String, action: String) async throws -> V2.BridgeProposal {
        struct Result: Decodable { let proposal: V2.BridgeProposal }
        return try await json(Result.self, request("POST", "bridge/proposals/\(id)/respond",
                                                   body: ["action": action])).proposal
    }
    func querySend(conversation: String, key: String, receipt: V2.PendingSend, homeHostID: String) async throws -> V2.SendResult {
        let req = try receiptRequest(receipt, conversation: conversation, key: key)
        return try await sendResult(req, conversation: conversation, key: key, receipt: receipt, homeHostID: homeHostID)
    }
    private func receiptRequest(_ receipt: V2.PendingSend, conversation: String, key: String) throws -> URLRequest {
        let path = "conversations/\(conversation)/message-requests/\(receipt.requestID)"
        guard receipt.clientMessageID == key, receipt.url == "/v2/" + path,
              conversation.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil,
              receipt.requestID.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil else {
            throw V2.APIError.invalidRequest
        }
        // Build the URL with the same paired HTTPS origin, bearer and pinned session.
        return try request("GET", path)
    }
    private func sendResult(_ request: URLRequest, conversation: String, key: String,
                            receipt: V2.PendingSend?, homeHostID: String?) async throws -> V2.SendResult {
        struct Envelope: Decodable {
            let status: String
            let requestID: String
            let clientMessageID: String
            let publisherHostID: String?
            let error: V2.ErrorEnvelope.Detail?
            enum CodingKeys: String, CodingKey {
                case status, error, requestID = "request_id", clientMessageID = "client_message_id"
                case publisherHostID = "publisher_host_id"
            }
        }
        let (data, response) = try await session.data(for: request)
        try validate(response, data: data)
        let statusCode = (response as? HTTPURLResponse)?.statusCode
        let decoder = V2.decoder
        if receipt == nil, statusCode == 200 || statusCode == 201,
           let direct = try? decoder.decode(V2.Sent.self, from: data) {
            return .accepted(direct)
        }
        let envelope = try decoder.decode(Envelope.self, from: data)
        guard envelope.clientMessageID == key, receipt == nil || envelope.requestID == receipt?.requestID else {
            throw V2.APIError.invalidRequest
        }
        switch (statusCode, envelope.status) {
        case (202, "pending"):
            let pending = try decoder.decode(V2.PendingSend.self, from: data)
            _ = try receiptRequest(pending, conversation: conversation, key: key)
            return .pending(pending)
        case (200, "accepted"):
            guard receipt != nil, let publisher = envelope.publisherHostID else { throw V2.APIError.invalidRequest }
            let sent = try decoder.decode(V2.Sent.self, from: data)
            return .accepted(.init(message: sent.message, turn: publisher == homeHostID ? sent.turn : nil))
        case (200, "rejected"):
            guard envelope.error?.code == "group_send_rejected" else { throw V2.APIError.invalidRequest }
            return .rejected("group_send_rejected")
        default:
            throw URLError(.badServerResponse)
        }
    }
    func turn(conversation: String, id: String) async throws -> V2.Turn {
        try await json(V2.Turn.self, request("GET", "conversations/\(conversation)/turns/\(id)"))
    }
    func connectors() async throws -> V2.ConnectorOverview {
        try await json(V2.ConnectorOverview.self, request("GET", "connectors"))
    }
    func createConnector(
        kind: String,
        displayName: String,
        scopeConfig: [String: Any] = [:],
        visibilityMode: V2.ConnectorVisibilityMode = .private
    ) async throws -> V2.ConnectorAccount {
        struct Result: Decodable { let account: V2.ConnectorAccount }
        let body: [String: Any] = [
            "kind": kind,
            "display_name": displayName,
            "scope_config": scopeConfig,
            "visibility_mode": visibilityMode.rawValue,
        ]
        return try await json(Result.self, request("POST", "connectors", body: body)).account
    }
    func updateConnector(
        id: String,
        visibilityMode: V2.ConnectorVisibilityMode? = nil,
        status: String? = nil
    ) async throws -> V2.ConnectorAccount {
        struct Result: Decodable { let account: V2.ConnectorAccount }
        var body: [String: Any] = [:]
        if let visibilityMode { body["visibility_mode"] = visibilityMode.rawValue }
        if let status { body["status"] = status }
        return try await json(Result.self, request("PATCH", "connectors/\(id)", body: body)).account
    }
    func deleteConnector(id: String) async throws {
        struct Result: Decodable { let deleted: Bool }
        _ = try await json(Result.self, request("DELETE", "connectors/\(id)"))
    }
    func syncConnector(id: String) async throws {
        struct Result: Decodable { let stored_raw_count: Int }
        _ = try await json(Result.self, request("POST", "connectors/\(id)/sync", body: [:]))
    }
    func ingestConnectorItems(id: String, items: [V2.ConnectorIngestItem]) async throws -> Int {
        struct Payload: Encodable { let items: [V2.ConnectorIngestItem] }
        struct Result: Decodable { let stored_raw_count: Int }
        var req = try request("POST", "connectors/\(id)/ingest")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try V2.encoder.encode(Payload(items: items))
        return try await json(Result.self, req).stored_raw_count
    }
    func respondConnectorWriteProposal(id: String, action: String) async throws -> V2.ConnectorWriteProposal {
        struct Result: Decodable { let proposal: V2.ConnectorWriteProposal }
        return try await json(Result.self, request("POST", "connectors/write-proposals/\(id)/respond",
                                                   body: ["action": action])).proposal
    }
    func markConnectorWriteProposalApplied(id: String, externalEventID: String) async throws -> V2.ConnectorWriteProposal {
        struct Result: Decodable { let proposal: V2.ConnectorWriteProposal }
        return try await json(Result.self, request("POST", "connectors/write-proposals/\(id)/applied",
                                                   body: ["external_event_id": externalEventID])).proposal
    }
    func respondMcpToolProposal(id: String, action: String) async throws -> V2.McpToolProposal {
        struct Result: Decodable { let proposal: V2.McpToolProposal }
        return try await json(Result.self, request("POST", "connectors/mcp-proposals/\(id)/respond",
                                                   body: ["action": action])).proposal
    }
    func entitlements() async throws -> V2.Entitlements {
        try await json(V2.Entitlements.self, request("GET", "entitlements"))
    }
    func cancel(conversation: String, turn: String, visibleLength: Int? = nil) async throws -> V2.Turn {
        try await json(V2.Turn.self, cancelRequest(conversation: conversation, turn: turn, visibleLength: visibleLength))
    }
    func cancelRequest(conversation: String, turn: String, visibleLength: Int?) throws -> URLRequest {
        var body: [String: Any] = [:]
        if let visibleLength { body["visible_length"] = visibleLength }
        return try request("POST", "conversations/\(conversation)/turns/\(turn)/cancel", body: body)
    }
    func reply(conversation: String, message: String, requestID: String) async throws -> V2.Turn {
        try await json(V2.Turn.self, replyRequest(conversation: conversation, message: message, requestID: requestID))
    }
    func replyRequest(conversation: String, message: String, requestID: String) throws -> URLRequest {
        try request("POST", "conversations/\(conversation)/messages/\(message)/reply", body: ["request_id": requestID])
    }
    func unpair() async throws {
        var request = try request("POST", "device/unpair", body: [:])
        request.timeoutInterval = 4
        let (data, response) = try await session.data(for: request)
        try validate(response, data: data)
    }
    func streamRequest(path: String, lastEventID: String?) throws -> URLRequest {
        guard path.hasPrefix("/v2/conversations/"), !path.contains(".."),
              let url = URL(string: path, relativeTo: baseURL)?.absoluteURL,
              url.scheme == baseURL.scheme, url.host == baseURL.host, url.port == baseURL.port else { throw V2.APIError.invalidRequest }
        var req = URLRequest(url: url)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        if let lastEventID { req.setValue(lastEventID, forHTTPHeaderField: "Last-Event-ID") }
        return req
    }
    func stream(path: String, lastEventID: String?, receive: @escaping (V2SSE.Event) async throws -> Bool) async throws {
        try await stream(try streamRequest(path: path, lastEventID: lastEventID), receive: receive)
    }

    func stream(_ request: URLRequest, receive: @escaping (V2SSE.Event) async throws -> Bool) async throws {
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            var data = Data()
            for try await byte in bytes { data.append(byte) }
            try validate(response, data: data)
            return
        }
        var parser = V2SSE()
        var lines = V2SSE.Lines()
        // AsyncBytes.lines 会跳过 SSE 帧边界的空行。
        for try await byte in bytes {
            try Task.checkCancellation()
            if let line = lines.append(byte), let event = parser.line(line), try await receive(event) { return }
        }
    }
}
