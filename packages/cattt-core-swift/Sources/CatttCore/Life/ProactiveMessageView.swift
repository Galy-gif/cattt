import SwiftUI

/// A recipient-specific wrapper; hiding never deletes a shared message or changes its item.
public struct ProactiveMessageView<Content: View>: View {
  let api: CloudAPIClient
  let id: String
  let proactive: Bool
  let canReduce: Bool
  let canStop: Bool
  let hidden: Bool
  let reviewState: String?
  let correctedContent: String?
  let original: String?
  let quote: () -> Void
  let refresh: () async -> Void
  let content: Content
  @State private var locallyHidden = false
  @State private var undoUntil: Date?
  @State private var notice: String?
  @State private var pending = false
  @State private var busy = false
  private enum Detail: String, Identifiable {
    case original, correction
    var id: String { rawValue }
  }
  @State private var detail: Detail?
  public init(
    api: CloudAPIClient, id: String, proactive: Bool, canStop: Bool, canReduce: Bool = true,
    hidden: Bool, reviewState: String?, correctedContent: String?, original: String? = nil,
    quote: @escaping () -> Void, refresh: @escaping () async -> Void,
    @ViewBuilder content: () -> Content
  ) {
    self.api = api
    self.id = id
    self.proactive = proactive
    self.canReduce = canReduce
    self.canStop = canStop
    self.hidden = hidden
    self.reviewState = reviewState
    self.correctedContent = correctedContent
    self.original = original
    self.quote = quote
    self.refresh = refresh
    self.content = content()
  }
  public var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if !hidden && !locallyHidden {
        content.contextMenu { if proactive { actions } }
        if proactive {
          HStack(spacing: 12) {
            Menu {
              actions
            } label: {
              Image(systemName: "ellipsis").frame(minWidth: 44, minHeight: 32)
            }
            .accessibilityLabel("消息选项")
            if reviewState == "corrected" {
              Button("已更正") {
                detail = .correction
              }.font(.caption)
            } else if pending || reviewState == "pending" {
              Text("待核实").font(.caption).foregroundStyle(.secondary)
            }
            if original != nil {
              Button("查看原消息") {
                detail = .original
              }.font(.caption)
            }
            if busy { ProgressView().controlSize(.small) }
          }
          .disabled(busy)
        }
        if let notice { Text(notice).font(.caption).foregroundStyle(.secondary) }
      }
      if let undoUntil, undoUntil > Date() {
        HStack {
          Text("已隐藏")
          Button("撤销") { act("undo_hide") }
        }.font(.caption)
      }
    }
    .sheet(item: $detail) { selected in
      NavigationStack {
        ScrollView {
          Text((selected == .original ? original : correctedContent) ?? "内容暂不可用，请稍后重试。")
            .textSelection(
              .enabled
            ).padding()
        }
        .navigationTitle(selected == .original ? "原消息（已更正）" : "更正内容")
        .toolbar {
          ToolbarItem(placement: .confirmationAction) { Button("关闭") { detail = nil } }
        }
      }
      .frame(minWidth: 280, minHeight: 180)
    }
  }
  @ViewBuilder private var actions: some View {
    Button("回复这条消息", action: quote)
    Button("信息有误") { act("incorrect") }
    if canStop { Button("这件事不再提醒") { act("stop") } }
    if canReduce { Button("这类消息少一些") { act("less") } }
    Button("隐藏这条消息") { act("hide") }
  }
  private func act(_ action: String) {
    guard !busy else { return }
    busy = true
    Task { @MainActor in
      do {
        let result = try await api.feedbackMessage(id, action: action)
        notice = result.notice
        if action == "incorrect" { pending = true }
        if action == "hide" {
          locallyHidden = true
          undoUntil = Date().addingTimeInterval(12)
        }
        if action == "undo_hide" {
          locallyHidden = false
          undoUntil = nil
        }
        await refresh()
        if action == "hide" {
          busy = false
          try? await Task.sleep(nanoseconds: 12_000_000_000)
          undoUntil = nil
        }
      } catch { notice = "操作没有成功，请重试。" }
      busy = false
    }
  }
}
