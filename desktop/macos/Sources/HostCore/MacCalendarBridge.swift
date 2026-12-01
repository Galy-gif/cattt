import EventKit
import Foundation

/// macOS 原生系统日历（EventKit）按需桥接：
/// 绝不在应用启动时自动弹权限，只在用户主动启用并点击同步或确认写回时访问白名单日历。
enum MacCalendarBridgeError: LocalizedError {
    case permissionDenied
    case noWritableCalendar

    var errorDescription: String? {
        switch self {
        case .permissionDenied:
            return "未获得系统日历访问权限，可在「系统设置 → 隐私与安全性 → 日历」中开启。"
        case .noWritableCalendar:
            return "未找到可写入的系统日历。"
        }
    }
}

final class MacCalendarBridge {
    private let store = EKEventStore()

    func requestAccess() async throws {
        let granted: Bool
        if #available(macOS 14.0, *) {
            granted = try await store.requestFullAccessToEvents()
        } else {
            granted = try await withCheckedThrowingContinuation { continuation in
                store.requestAccess(to: .event) { ok, error in
                    if let error { continuation.resume(throwing: error) }
                    else { continuation.resume(returning: ok) }
                }
            }
        }
        guard granted else { throw MacCalendarBridgeError.permissionDenied }
    }

    func availableCalendarNames() -> [String] {
        store.calendars(for: .event).map(\.title).sorted()
    }

    func fetchEvents(calendarNames: [String] = [], lookaheadDays: Int = 14) -> [V2.ConnectorIngestItem] {
        let now = Date()
        let start = now.addingTimeInterval(-12 * 3600)
        let end = now.addingTimeInterval(TimeInterval(max(1, min(90, lookaheadDays)) * 86_400))
        let allCalendars = store.calendars(for: .event)
        let selected: [EKCalendar]
        if calendarNames.isEmpty {
            selected = allCalendars
        } else {
            let allow = Set(calendarNames)
            selected = allCalendars.filter { allow.contains($0.title) }
        }
        guard !selected.isEmpty else { return [] }
        let predicate = store.predicateForEvents(withStart: start, end: end, calendars: selected)
        return store.events(matching: predicate).compactMap { event in
            guard let id = event.eventIdentifier, !id.isEmpty else { return nil }
            let title = (event.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty else { return nil }
            var meta: [String: String] = ["calendar_name": event.calendar.title]
            if let location = event.location, !location.isEmpty {
                meta["location"] = String(location.prefix(200))
            }
            return V2.ConnectorIngestItem(
                externalId: id,
                itemKind: "calendar_event",
                title: String(title.prefix(400)),
                bodyText: String((event.notes ?? "").prefix(2000)),
                startAt: Int64(event.startDate.timeIntervalSince1970 * 1000),
                endAt: Int64(event.endDate.timeIntervalSince1970 * 1000),
                metadata: meta,
                deleted: event.status == .canceled
            )
        }
    }

    func applyWriteProposal(_ proposal: V2.ConnectorWriteProposal) throws -> String {
        let event: EKEvent
        if let existingID = proposal.externalEventId, let existing = store.event(withIdentifier: existingID) {
            event = existing
        } else {
            event = EKEvent(eventStore: store)
            guard let calendar = store.defaultCalendarForNewEvents
                ?? store.calendars(for: .event).first(where: { $0.allowsContentModifications }) else {
                throw MacCalendarBridgeError.noWritableCalendar
            }
            event.calendar = calendar
        }
        event.title = proposal.title
        event.startDate = Date(timeIntervalSince1970: TimeInterval(proposal.startsAt) / 1000)
        event.endDate = Date(timeIntervalSince1970: TimeInterval(proposal.endsAt) / 1000)
        if !proposal.notes.isEmpty {
            event.notes = proposal.notes
        }
        try store.save(event, span: .thisEvent, commit: true)
        return event.eventIdentifier ?? UUID().uuidString
    }
}
