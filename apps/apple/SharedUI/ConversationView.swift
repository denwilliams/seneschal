import SwiftUI
import SeneschalCore

/// Where a composer sends. Shown in words beside every composer, so a message can never go somewhere unexpected.
struct ConversationTarget: Equatable {
    var project: String
    /// Nil for the main conversation.
    var thread: String?

    var placeholder: String { thread == nil ? "Message \(project)" : "Reply in this thread" }
    var description: String { thread.map { "Thread: \($0)" } ?? "Main conversation" }
}

struct ConversationView: View {
    private static let bottomID = "conversation.bottom"
    @State private var settleUntil: Date?
    @Bindable var model: ConversationModel
    let target: ConversationTarget
    /// Why sending is off, when it is.
    let sendUnavailableReason: String?

    var body: some View {
        VStack(spacing: 0) {
            if case .reconnecting = model.connection {
                Banner(icon: "wifi.exclamationmark", text: "Reconnecting. History is re-read when the connection returns.")
            }
            content
            Divider()
            Composer(model: model, target: target, unavailableReason: composerUnavailableReason)
        }
    }

    private var composerUnavailableReason: String? {
        if let sendUnavailableReason { return sendUnavailableReason }
        if model.state.redacted { return "Direct messages are shown as hidden and cannot be answered from the app." }
        // A main conversation whose store is closed is not locked: the harness opens the store for the next message, here
        // as in Slack. A thread the harness cannot read is one it will not take a reply for (an old scheduled run, say).
        if model.state.loadedOnce && !model.state.available && target.thread != nil {
            return "The harness no longer has this conversation, so it cannot take a reply here. Write in the main conversation, or reply in its Slack thread."
        }
        return nil
    }

    @ViewBuilder private var content: some View {
        if !model.state.loadedOnce {
            if let error = model.loadError {
                ContentUnavailableView {
                    Label("Could not load this conversation", systemImage: "exclamationmark.triangle")
                } description: { Text(error.userMessage) } actions: {
                    Button("Try again") { model.requestRefresh() }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView("Loading conversation…").frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        } else if !model.state.available && model.state.outgoing.isEmpty {
            ContentUnavailableView("Conversation unavailable", systemImage: "tray", description: Text((model.state.unavailableReason ?? "The harness cannot read this conversation right now.")
                + (composerUnavailableReason == nil ? "\n\nYou can still send a message. The harness opens the project for it, as it does for a message in Slack." : "")))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if model.state.entries.isEmpty && model.state.outgoing.isEmpty && model.state.draft == nil {
            ContentUnavailableView("No messages yet", systemImage: "bubble.left.and.bubble.right", description: Text(target.thread == nil ? "This is the start of the project's main conversation." : "Nothing has been said in this thread yet."))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            transcript
        }
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if model.state.olderCursor != nil {
                        HStack {
                            Spacer()
                            if model.isLoadingOlder { ProgressView().controlSize(.small) } else {
                                Button("Load earlier messages") {
                                    let anchor = model.state.entries.first?.key
                                    Task {
                                        await model.loadOlder()
                                        if let anchor { proxy.scrollTo(anchor, anchor: .top) }
                                    }
                                }
                                .buttonStyle(.borderless).font(.callout)
                            }
                            Spacer()
                        }
                    }
                    ForEach(model.state.entries) { entry in
                        EntryRow(entry: entry).id(entry.key)
                    }
                    ForEach(model.state.outgoing) { message in
                        OutgoingRow(message: message, retry: { model.retry(message.id) }, discard: { model.discard(message.id) })
                    }
                    if let draft = model.state.draft, !draft.isEmpty {
                        DraftRow(draft: draft)
                    } else if model.state.isBusy {
                        HStack(spacing: 6) { RunningDot(); Text("Working…").font(.caption).foregroundStyle(.secondary) }
                    }
                    if let error = model.loadError {
                        Label(error.userMessage, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.secondary)
                    }
                    Color.clear.frame(height: 1).id(Self.bottomID)
                }
                .frame(maxWidth: Theme.readableWidth, alignment: .leading)
                .padding(.horizontal, 20).padding(.vertical, 16)
                .frame(maxWidth: .infinity)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { _ in
                    // A lazy stack only learns its rows' real heights as they come on screen, so one jump to the
                    // end lands short of the newest message. While the conversation is opening, follow the end
                    // each time the measured height changes; that stops once it settles or the person scrolls.
                    guard let until = settleUntil, Date() < until else { settleUntil = nil; return }
                    DispatchQueue.main.async { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
                }
            }
            .accessibilityIdentifier("transcript-\(model.threadKey)")
            .defaultScrollAnchor(.bottom)
            .simultaneousGesture(DragGesture(minimumDistance: 4).onChanged { _ in settleUntil = nil })
            .onChange(of: model.state.entries.isEmpty) { _, isEmpty in
                if !isEmpty {
                    settleUntil = Date().addingTimeInterval(1.5)
                    DispatchQueue.main.async { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
                }
            }
            .onChange(of: model.state.outgoing.count) { old, new in
                if new > old { withAnimation { proxy.scrollTo(Self.bottomID, anchor: .bottom) } }
            }
            .onAppear {
                settleUntil = Date().addingTimeInterval(1.5)
                proxy.scrollTo(Self.bottomID, anchor: .bottom)
            }
        }
    }
}

struct Banner: View {
    let icon: String
    let text: String

    var body: some View {
        Label(text, systemImage: icon).font(.caption)
            .frame(maxWidth: .infinity).padding(.vertical, 6).padding(.horizontal, 12)
            .background(Theme.attention.opacity(0.15))
    }
}

struct Composer: View {
    @Bindable var model: ConversationModel
    let target: ConversationTarget
    let unavailableReason: String?
    @FocusState private var focused: Bool
    @Environment(DictationModel.self) private var dictation

    /// Identifies this composer to the shared microphone, so speech lands only in the conversation it was started from.
    private var dictationOwner: String { "\(model.channelId)/\(model.threadKey)" }
    private var dictationPhase: DictationModel.Phase { dictation.phase(for: dictationOwner) }

    private var canSend: Bool {
        unavailableReason == nil && !model.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: target.thread == nil ? "bubble.left" : "arrow.turn.down.right").imageScale(.small)
                Text(target.project).fontWeight(.medium)
                Text("·")
                Text(target.description).lineLimit(1)
                if model.state.isBusy && unavailableReason == nil {
                    Text("· busy: a new message waits its turn").lineLimit(1)
                }
            }
            .font(.caption).foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Sending to \(target.project), \(target.description)")

            #if os(macOS)
            ReplySpeechControls(model: model)
            #endif

            if let unavailableReason {
                Label(unavailableReason, systemImage: "lock").font(.callout).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12).padding(.vertical, 9)
                    .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 12))
            } else {
                HStack(alignment: .bottom, spacing: 8) {
                    TextField(target.placeholder, text: $model.composerText, axis: .vertical)
                        .textFieldStyle(.plain).lineLimit(1...8).focused($focused)
                        .accessibilityIdentifier("composer-\(model.threadKey)")
                        .onSubmit { send() }
                    if dictation.isAvailable { microphoneButton }
                    Button(action: send) {
                        Image(systemName: "arrow.up.circle.fill").font(.title2)
                    }
                    .buttonStyle(.borderless).disabled(!canSend)
                    .keyboardShortcut(.return, modifiers: .command)
                    .accessibilityLabel("Send to \(target.project), \(target.description)")
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: 12).strokeBorder(focused ? Theme.accent.opacity(0.7) : Theme.hairline))
                dictationStatus
            }
        }
        .frame(maxWidth: Theme.readableWidth)
        .padding(.horizontal, 20).padding(.vertical, 12)
        .frame(maxWidth: .infinity)
    }

    private func send() {
        guard canSend else { return }
        model.send()
    }

    private func toggleDictation() {
        dictation.dismissError()
        dictation.toggle(owner: dictationOwner) { text in
            model.composerText = DictationModel.merge(model.composerText, with: text)
            focused = true
        }
    }

    private var microphoneButton: some View {
        let recording = dictationPhase == .recording
        let working = dictationPhase == .preparing || dictationPhase == .transcribing
        return Button(action: toggleDictation) {
            if working { ProgressView().controlSize(.small).frame(width: 22, height: 22) } else {
                Image(systemName: recording ? "stop.circle.fill" : "mic").font(.title2)
                    .foregroundStyle(recording ? Color.red : Color.secondary)
            }
        }
        .buttonStyle(.borderless)
        .disabled(working || (dictation.isBusy && dictation.owner != dictationOwner))
        .keyboardShortcut("d", modifiers: [.command, .shift])
        .accessibilityLabel(recording ? "Stop dictation" : "Dictate a message")
        .help(recording ? "Stop and turn speech into text" : "Dictate (Shift-Command-D). Speech becomes text you can edit before sending.")
    }

    @ViewBuilder private var dictationStatus: some View {
        switch dictationPhase {
        case .idle: EmptyView()
        case .recording:
            HStack(spacing: 6) {
                Circle().fill(.red).frame(width: 7, height: 7)
                Text("Listening. Press the microphone again when you are done.")
                Spacer()
                Button("Cancel") { dictation.cancel() }.buttonStyle(.borderless)
            }.font(.caption).foregroundStyle(.secondary)
        case .preparing:
            Text(dictation.modelReady ? "Getting ready…" : "Getting the speech model ready. The first time downloads it, which can take a few minutes.")
                .font(.caption).foregroundStyle(.secondary)
        case .transcribing:
            Text("Turning speech into text…").font(.caption).foregroundStyle(.secondary)
        case .failed(let error):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Label(error.userMessage, systemImage: "exclamationmark.triangle").foregroundStyle(.secondary)
                Spacer()
                Button("Dismiss") { dictation.dismissError() }.buttonStyle(.borderless)
            }.font(.caption)
        }
    }
}
