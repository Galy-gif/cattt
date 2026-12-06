import SwiftUI

#if os(iOS)
  import UIKit
#elseif os(macOS)
  import AppKit
#endif

public struct NotificationPreferences: Codable, Equatable, Sendable {
  public var pushEnabled = true
  public var startMinute = 540
  public var endMinute = 1320
  public var dailyLimit = 12
  public var minIntervalMinutes = 15
  public var companionDailyLimit = 2
  public var companionIntervalMinutes = 240
  public init() {}
  var row: Row {
    [
      "pushEnabled": .bool(pushEnabled), "startMinute": .int(startMinute),
      "endMinute": .int(endMinute), "dailyLimit": .int(dailyLimit),
      "minIntervalMinutes": .int(minIntervalMinutes),
      "companionDailyLimit": .int(companionDailyLimit),
      "companionIntervalMinutes": .int(companionIntervalMinutes),
    ]
  }
}
public struct LocalNotificationPermission: Decodable {
  public let allowed: Bool
  public let messageId: String?
}
extension CloudAPIClient {
  public func localNotificationPermission(_ id: String) async throws -> LocalNotificationPermission
  { try await call("GET", "notifications/\(component(id))/local") }
  public func saveNotificationPreferences(_ value: NotificationPreferences) async throws
    -> MemberSettings
  {
    try await call("PUT", "settings", ["notifications": .object(value.row)])
  }
  public func feedbackMessage(_ id: String, action: String) async throws -> MessageFeedbackResult {
    try await call("POST", "messages/\(component(id))/feedback", ["action": .string(action)])
  }
}
public struct MessageFeedbackResult: Decodable {
  public let ok: Bool
  public let notice: String
}

public struct NotificationPreferencesView: View {
  let api: CloudAPIClient
  @Environment(\.dismiss) private var dismiss
  @State private var value = NotificationPreferences()
  @State private var loaded = false
  @State private var saving = false
  @State private var error: String?
  public init(api: CloudAPIClient) { self.api = api }
  private func time(_ key: WritableKeyPath<NotificationPreferences, Int>) -> Binding<Date> {
    Binding(
      get: {
        Calendar.current.startOfDay(for: Date()).addingTimeInterval(
          Double(value[keyPath: key]) * 60)
      },
      set: {
        let parts = Calendar.current.dateComponents([.hour, .minute], from: $0)
        value[keyPath: key] = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
      })
  }
  public var body: some View {
    NavigationStack {
      Form {
        Section {
          Toggle("允许系统通知", isOn: $value.pushEnabled)
          Text("关闭后消息仍保留在聊天中。弹窗、声音和专注模式遵循手机或电脑的系统设置。")
            .font(.footnote).foregroundStyle(.secondary)
          Button("打开系统通知设置") {
            #if os(iOS)
              if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                UIApplication.shared.open(url)
              }
            #elseif os(macOS)
              if let url = URL(
                string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")
              {
                NSWorkspace.shared.open(url)
              }
            #endif
          }
        }
        Section("主动推送时段") {
          DatePicker("开始", selection: time(\.startMinute), displayedComponents: .hourAndMinute)
          DatePicker("结束", selection: time(\.endMinute), displayedComponents: .hourAndMinute)
          Text("按你当前的时区；开始和结束相同表示全天允许，也支持跨午夜时段。明确约定时间的提醒按约定执行。")
            .font(.footnote).foregroundStyle(.secondary)
        }
        Section("主动推送频率") {
          Stepper("每天最多 \(value.dailyLimit) 条", value: $value.dailyLimit, in: 0...100)
          Stepper(
            "至少间隔 \(value.minIntervalMinutes) 分钟", value: $value.minIntervalMinutes, in: 0...1440,
            step: 15)
          Text("这是上限，不会为了凑数发送。多设备和重试只计一条；明确设置的提醒不占这个额度。超额消息留在聊天中。")
            .font(.footnote).foregroundStyle(.secondary)
          DisclosureGroup("闲聊和关心的频率") {
            Stepper(
              "每天最多 \(value.companionDailyLimit) 条", value: $value.companionDailyLimit, in: 0...100)
            Stepper(
              "至少间隔 \(value.companionIntervalMinutes) 分钟", value: $value.companionIntervalMinutes,
              in: 0...1440, step: 30)
          }
        }
        if let error { Text(error).foregroundStyle(.red) }
      }
      .disabled(!loaded || saving)
      .navigationTitle("主动通知")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button(saving ? "保存中…" : "保存") {
            saving = true
            Task {
              do {
                _ = try await api.saveNotificationPreferences(value)
                dismiss()
              } catch { self.error = "保存失败，请重试。" }
              saving = false
            }
          }.disabled(!loaded || saving)
        }
      }
      .task {
        do {
          value = try await api.settings().notifications ?? NotificationPreferences()
          loaded = true
        } catch { self.error = "读取设置失败，请关闭后重试。" }
      }
    }
    #if os(macOS)
      .frame(minWidth: 440, minHeight: 530)
    #endif
  }
}
