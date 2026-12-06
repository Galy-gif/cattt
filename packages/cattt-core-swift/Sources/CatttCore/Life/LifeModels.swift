import Foundation

public struct LifeScope: Codable, Sendable {
  public var notionPages: [String]
  public var notionDatabases: [String]
  public var gmailQuery: String
  public var categories: [String]
  public init(notionPages: [String] = [], notionDatabases: [String] = [], gmailQuery: String = "", categories: [String] = ["course", "travel", "bill", "other"]) {
    self.notionPages = notionPages; self.notionDatabases = notionDatabases
    self.gmailQuery = gmailQuery; self.categories = categories
  }
  var row: Row {
    ["notionPages": .array(notionPages.map(JSONValue.string)), "notionDatabases": .array(notionDatabases.map(JSONValue.string)), "gmailQuery": .string(gmailQuery), "categories": .array(categories.map(JSONValue.string))]
  }
  public static func notionIDs(_ text: String) throws -> [String] {
    let values = text.split(whereSeparator: { $0.isWhitespace || $0 == "," || $0 == "，" }).map(String.init)
    return try values.map { value in
      let component: String
      if value.contains("://") {
        guard let url = URL(string: value), url.scheme == "https", let host = url.host,
          host == "notion.so" || host.hasSuffix(".notion.so") || host == "notion.site" || host.hasSuffix(".notion.site") else { throw CloudError.invalid }
        component = url.lastPathComponent
      } else { component = value }
      let pattern = "([a-fA-F0-9]{32}|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$"
      guard let range = component.range(of: pattern, options: .regularExpression) else { throw CloudError.invalid }
      return String(component[range])
    }
  }
}
public struct LifeConnection: Decodable, Identifiable, Sendable {
  public let id: String, provider: String, status: String
  public let scope: LifeScope
  public let lastSyncedAt: Int?, lastError: String?
}
public struct LifeItem: Decodable, Identifiable, Sendable {
  public let id: String, title: String, category: String, status: String, sourceURL: String, evidence: String, connectionId: String
  public let details: String?
  public let dueAt: Int?
  public let dateOnly: Bool
  public let acknowledged: Bool?
  public let snoozeUntil: Int?
  public let nextReminderAt: Int?
  public let subjectId: String?
}
public struct LifeOverview: Decodable, Sendable {
  public let connections: [LifeConnection], items: [LifeItem]
  public let available: [String: Bool]
}
public struct LifeAuthorization: Decodable { public let url: URL }
extension CloudAPIClient {
  public func lifeOverview() async throws -> LifeOverview { try await call("GET", "life") }
  public func connectLife(provider: String, scope: LifeScope) async throws -> LifeAuthorization {
    try await call("POST", "life/connect", ["provider": .string(provider), "scope": .object(scope.row), "consent": .bool(true)])
  }
  public func syncLife(_ id: String) async throws -> LifeOverview {
    try await call("POST", "life/connections/\(component(id))/sync")
  }
  public func disconnectLife(_ id: String) async throws -> OK { try await call("POST", "life/connections/\(component(id))/disconnect") }
  public func setLifeCategories(_ id: String, categories: [String]) async throws -> OK {
    try await call("PUT", "life/connections/\(component(id))/categories", ["categories": .array(categories.map(JSONValue.string))])
  }
  public func respondLife(_ id: String, action: String, until: Int? = nil) async throws -> OK {
    var body: Row = ["action": .string(action)]; body["until"] = until.map(JSONValue.int)
    return try await call("POST", "life/items/\(component(id))/respond", body)
  }
}
