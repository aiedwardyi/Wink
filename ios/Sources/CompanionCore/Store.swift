// The client's state, and the fold that maintains it.
//
// This mirrors the reducer in `src/state/store.tsx`, and is deliberately a
// plain struct with a pure `apply(_:)` rather than anything observable: the
// fold is the part worth testing, and it should be testable without a
// server, a socket, or a UI.
//
// The harness has already turned provider events into settled messages, so
// the work here is small — append, patch, replace. That is the whole reason
// a phone client is a weekend of work rather than a rewrite.
import Foundation

public struct CompanionState: Sendable {
    public var bots: [Bot] = []
    public var rooms: [Room] = []
    /// Transcripts by thread, which is the key both bots and rooms share.
    public var messages: [String: [Message]] = [:]
    /// Whether there is more transcript above what we hold, per thread.
    public var hasMore: [String: Bool] = [:]
    public var olderCursors: [String: String] = [:]
    public var branchVersions: [String: [String: ThreadVersion]] = [:]
    private var threadAttention: [String: ThreadAttention] = [:]
    private var searchWindow: (threadId: String, page: ThreadPage)?
    /// The last frame we folded — what a reconnect resumes from.
    public var cursor: String?
    /// Notifications that arrived while connected, newest last. Kept as a
    /// small recent window until the app has a real notification surface.
    public var notifications: [NotificationFrame] = []
    /// The reply being typed, per thread — cleared when it settles into a
    /// `Message`. Not persisted and not hydrated: it is what is happening
    /// right now, and a reconnect that missed it gets the settled message
    /// instead, which is strictly better.
    public var streaming: [String: String] = [:]
    /// The bot's reasoning, per thread, when the provider emits it. Kept
    /// apart from `streaming` because it is not the answer — running them
    /// together reads as the bot contradicting itself mid-sentence.
    public var reasoning: [String: String] = [:]
    /// The latest frame of each bot's computer, base64, while something is
    /// watching. Only ever populated when the stream was opened with
    /// `screens=on`, and only the newest frame is kept — these are hundreds
    /// of kilobytes each and a history of them is worth nothing.
    public var screens: [String: ScreenFrame] = [:]

    public init() {}

    // MARK: - Reading

    /// Named `transcript`, not `messages`: sharing a base name with the
    /// stored property compiles but reads as if one shadows the other.
    public func transcript(forThread threadId: String) -> [Message] {
        messages[threadId] ?? []
    }

    /// The active branch of a bot conversation. Rooms and legacy linear
    /// threads return their full transcript.
    public func visibleTranscript(forThread threadId: String) -> [Message] {
        let all = transcript(forThread: threadId)
        guard let leafId = bot(forThread: threadId)?.activeLeafId else { return all }
        let byId = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { _, newest in newest })
        guard var current = byId[leafId] else { return all }
        var visible: [Message] = []
        var visited = Set<String>()
        while visited.insert(current.id).inserted {
            visible.append(current)
            guard let parentId = current.parentId, let parent = byId[parentId] else { break }
            current = parent
        }
        return visible.reversed()
    }

    public func bot(_ id: String) -> Bot? {
        bots.first { $0.id == id }
    }

    public func bot(forThread threadId: String) -> Bot? {
        bots.first { $0.threadId == threadId }
    }

    public func room(forThread threadId: String) -> Room? {
        rooms.first { $0.threadId == threadId }
    }

    public func needsOpeningPage(forThread threadId: String) -> Bool {
        hasMore[threadId] == true && threadAttention[threadId] == nil
    }

    public mutating func installOpeningPage(_ page: ThreadPage, forThread threadId: String, replacingTail previousTail: String?) {
        guard needsOpeningPage(forThread: threadId), page.facts != nil,
              transcript(forThread: threadId).last?.id == previousTail else { return }
        if var bot = bot(forThread: threadId) {
            bot.messages = page.messages
            bot.activeLeafId = page.activeLeafId
            bot.hasMore = page.hasMore
            bot.olderCursor = page.olderCursor
            bot.versions = page.versions
            bot.facts = page.facts
            apply(.bot(bot))
        } else if var room = room(forThread: threadId) {
            room.messages = page.messages
            room.hasMore = page.hasMore
            room.olderCursor = page.olderCursor
            room.facts = page.facts
            apply(.room(room))
        }
    }

    public func needsBranchReload(threadId: String, leafId: String?, window: ThreadPage? = nil) -> Bool {
        guard let leafId, bot(forThread: threadId) != nil else { return false }
        if let window { return !window.messages.contains { $0.id == leafId } }
        return hasMore[threadId] == true && !transcript(forThread: threadId).contains { $0.id == leafId }
    }

    /// Install a branch and its transcript together, after the reload finishes.
    public mutating func installReloadedBranch(threadId: String, leafId: String, rows: [Message], hasMore: Bool = false,
                                               olderCursor: String? = nil, facts: ThreadAttention? = nil,
                                               versions: [String: ThreadVersion]? = nil, replacing previousLeaf: String?) {
        guard let bot = bot(forThread: threadId), bot.activeLeafId == previousLeaf,
              rows.contains(where: { $0.id == leafId }) else { return }
        apply(.thread(threadId: threadId, activeLeafId: leafId, window: ThreadPage(messages: rows, hasMore: hasMore, olderCursor: olderCursor, facts: facts, versions: versions)))
    }

    /// Every unanswered approval or question, newest first. This is the
    /// screen the whole companion exists for.
    public var pendingApprovals: [(threadId: String, message: Message)] {
        var out: [(threadId: String, message: Message)] = []
        let activeThreads = bots.map(\.threadId) + rooms.map(\.threadId)
        for threadId in activeThreads {
            let candidates = threadAttention[threadId]?.requests ?? visibleTranscript(forThread: threadId)
            for message in candidates where message.card?.isPending == true {
                out.append((threadId: threadId, message: message))
            }
        }
        return out.sorted { $0.message.at > $1.message.at }
    }

    /// Chats worth a badge.
    public var unreadCount: Int {
        bots.filter { $0.unread && $0.hidden != true }.count + rooms.filter(\.unread).count
    }

    // MARK: - Hydrating

    /// Replace everything from a `GET /api/bots` response.
    public mutating func hydrate(_ fleet: Fleet) {
        bots = fleet.bots
        rooms = fleet.groups
        messages.removeAll()
        hasMore.removeAll()
        olderCursors.removeAll()
        threadAttention.removeAll()
        branchVersions.removeAll()
        for bot in fleet.bots {
            messages[bot.threadId] = bot.messages ?? []
            hasMore[bot.threadId] = bot.hasMore ?? false
            olderCursors[bot.threadId] = bot.olderCursor
            threadAttention[bot.threadId] = bot.facts
            branchVersions[bot.threadId] = bot.versions ?? bot.facts?.versions
        }
        for room in fleet.groups {
            messages[room.threadId] = room.messages ?? []
            hasMore[room.threadId] = room.hasMore ?? false
            olderCursors[room.threadId] = room.olderCursor
            threadAttention[room.threadId] = room.facts
        }
    }

    /// Prepend an older page fetched for scrollback.
    public mutating func prepend(_ page: ThreadPage, toThread threadId: String) {
        let existing = messages[threadId] ?? []
        let known = Set(existing.map(\.id))
        messages[threadId] = page.messages.filter { !known.contains($0.id) } + existing
        hasMore[threadId] = page.hasMore ?? false
        olderCursors[threadId] = page.olderCursor
        if let versions = page.versions { branchVersions[threadId, default: [:]].merge(versions) { _, new in new } }
    }

    public func searchPage(forThread threadId: String) -> ThreadPage? {
        searchWindow?.threadId == threadId ? searchWindow?.page : nil
    }

    public mutating func leaveSearch(inThread threadId: String) {
        if searchWindow?.threadId == threadId { searchWindow = nil }
    }

    public mutating func prependSearch(_ page: ThreadPage, inThread threadId: String, before: String) {
        guard var held = searchPage(forThread: threadId),
              (held.olderCursor ?? held.messages.first?.id) == before else { return }
        let known = Set(held.messages.map(\.id))
        held.messages = page.messages.filter { !known.contains($0.id) } + held.messages
        held.hasMore = page.hasMore
        held.olderCursor = page.olderCursor
        searchWindow = (threadId, held)
        if let versions = page.versions { branchVersions[threadId, default: [:]].merge(versions) { _, new in new } }
    }

    /// Merge a connected search page. A disconnected page has its own
    /// viewport and cursor so the live branch can keep paging independently.
    public mutating func merge(_ page: ThreadPage, intoThread threadId: String) {
        if let versions = page.versions { branchVersions[threadId, default: [:]].merge(versions) { _, new in new } }
        let visible = Set(visibleTranscript(forThread: threadId).map(\.id))
        guard page.messages.contains(where: { visible.contains($0.id) }) else {
            searchWindow = (threadId, page)
            return
        }
        searchWindow = nil
        var byId = Dictionary(
            uniqueKeysWithValues: (messages[threadId] ?? []).map { ($0.id, $0) }
        )
        for message in page.messages { byId[message.id] = message }
        messages[threadId] = byId.values.sorted {
            $0.at == $1.at ? $0.id < $1.id : $0.at < $1.at
        }
        if let oldest = messages[threadId]?.first?.id, page.messages.first?.id == oldest {
            if let more = page.hasMore { hasMore[threadId] = more }
            olderCursors[threadId] = page.olderCursor ?? (hasMore[threadId] == true ? oldest : nil)
        }
    }

    private mutating func installSnapshot(_ page: ThreadPage, forThread threadId: String, retainPrefix: Bool) {
        let existing = transcript(forThread: threadId)
        let suppliedVersions = page.versions ?? page.facts?.versions
        let firstId = page.messages.first?.id
        let prefixEnd = retainPrefix && page.facts != nil ? existing.firstIndex(where: { $0.id == firstId }) : nil
        if let prefixEnd, prefixEnd > 0 {
            messages[threadId] = Array(existing[..<prefixEnd]) + page.messages
            if let suppliedVersions { branchVersions[threadId, default: [:]].merge(suppliedVersions) { _, new in new } }
        } else {
            messages[threadId] = page.messages
            hasMore[threadId] = page.hasMore ?? false
            olderCursors[threadId] = page.olderCursor
            branchVersions[threadId] = suppliedVersions
        }
        threadAttention[threadId] = page.facts
    }

    /// User-message alternatives created by edit-and-retry, oldest first.
    public func versions(of message: Message, inThread threadId: String) -> [Message] {
        guard message.role == .user, message.kind == .text else { return [] }
        return transcript(forThread: threadId)
            .filter { $0.role == .user && $0.kind == .text && $0.parentId == message.parentId }
            .sorted { $0.at == $1.at ? $0.id < $1.id : $0.at < $1.at }
    }

    // MARK: - Folding

    public mutating func apply(_ streamFrame: StreamFrame) {
        apply(streamFrame.frame)
    }

    private mutating func applyRequests(_ facts: ThreadAttention?, row: Message, threadId: String, appended: Bool) {
        if let facts, facts.requests != nil {
            threadAttention[threadId] = facts
            return
        }
        guard var attention = threadAttention[threadId], var requests = attention.requests else { return }
        if let index = requests.firstIndex(where: { $0.id == row.id }) {
            if row.card?.isPending == true { requests[index] = row }
            else { requests.remove(at: index) }
        } else if appended && row.card?.isPending == true {
            requests.append(row)
        } else { return }
        attention.requests = requests
        threadAttention[threadId] = attention
    }

    public mutating func apply(_ frame: Frame) {
        switch frame {
        case .hello:
            // A hello describes the server's latest position, not one this
            // client has folded. Session commits it only after a cold
            // hydration succeeds; resumed streams advance frame by frame.
            break

        case let .message(threadId, message, facts, imported):
            applyRequests(facts, row: message, threadId: threadId, appended: !imported || bot(forThread: threadId) == nil)
            if imported && threadAttention[threadId] != nil && bot(forThread: threadId) != nil { break }
            append(message, to: threadId)
            if let index = bots.firstIndex(where: { $0.threadId == threadId }) {
                bots[index].activeLeafId = message.id
            }
            // A settled reply supersedes whatever was streaming into it.
            // Without this the live bubble survives alongside the real one:
            // the tail renders below any card or chip that settled next, and
            // the next block's deltas append onto the duplicated tail
            // instead of starting fresh. The desktop client learned this the
            // hard way; no reason to learn it twice.
            if message.role == .bot, message.kind == .text {
                clearStream(threadId)
            }

        case let .messagePatch(threadId, message, facts):
            applyRequests(facts, row: message, threadId: threadId, appended: false)
            var thread = messages[threadId] ?? []
            if let index = thread.firstIndex(where: { $0.id == message.id }) {
                thread[index] = message
                messages[threadId] = thread
            } else if threadAttention[threadId] == nil {
                // a patch for something we never saw — the append is more
                // useful than dropping it, and dedupes on id anyway
                append(message, to: threadId)
            }

        case let .thread(threadId, activeLeafId, window):
            if needsBranchReload(threadId: threadId, leafId: activeLeafId, window: window) { break }
            if let index = bots.firstIndex(where: { $0.threadId == threadId }) {
                if let window {
                    installSnapshot(window, forThread: threadId, retainPrefix: false)
                    bots[index].messages = window.messages
                }
                bots[index].activeLeafId = activeLeafId
            }
            // A branch switch changes which in-flight tail is meaningful.
            // Keeping the old branch's partial answer below the new leaf is
            // indistinguishable from the bot replying on the wrong branch.
            clearStream(threadId)

        case let .bot(bot):
            // Ordinary frames omit messages and must preserve the transcript.
            // Task switches deliberately include the new task's transcript;
            // that is authoritative and must replace the previous context.
            if let index = bots.firstIndex(where: { $0.id == bot.id }) {
                var merged = bot
                let previous = bots[index]
                if let replacement = bot.messages {
                    installSnapshot(ThreadPage(messages: replacement, hasMore: bot.hasMore, olderCursor: bot.olderCursor, facts: bot.facts, versions: bot.versions), forThread: bot.threadId, retainPrefix: previous.threadId == bot.threadId)
                    merged.messages = messages[bot.threadId]
                    clearStream(previous.threadId)
                    if previous.threadId != bot.threadId { clearStream(bot.threadId) }
                } else {
                    merged.messages = previous.messages
                    merged.activeLeafId = bot.activeLeafId ?? previous.activeLeafId
                }
                bots[index] = merged
            } else {
                bots.append(bot)
                if messages[bot.threadId] == nil {
                    installSnapshot(ThreadPage(messages: bot.messages ?? [], hasMore: bot.hasMore, olderCursor: bot.olderCursor, facts: bot.facts, versions: bot.versions), forThread: bot.threadId, retainPrefix: false)
                }
            }

        case let .botDeleted(botId):
            if let index = bots.firstIndex(where: { $0.id == botId }) {
                let threadId = bots[index].threadId
                messages.removeValue(forKey: threadId)
                hasMore.removeValue(forKey: threadId)
                olderCursors.removeValue(forKey: threadId)
                threadAttention.removeValue(forKey: threadId)
                branchVersions.removeValue(forKey: threadId)
                // Everything else keyed by this bot goes too. A deleted bot
                // whose live text survives is a thread that keeps "typing"
                // with nothing to type into, and a retained screen frame is
                // hundreds of kilobytes of a desktop nobody can look at any
                // more — held for as long as the app runs, because deletion
                // was the last event that could ever mention this id.
                clearStream(threadId)
                clearScreen(botId)
                bots.remove(at: index)
            }

        case let .room(room):
            if let index = rooms.firstIndex(where: { $0.id == room.id }) {
                var merged = room
                let previous = rooms[index]
                // Ordinary room frames are metadata-only and preserve the
                // active transcript. A task switch includes messages and is
                // authoritative, just like a bot task switch.
                if let replacement = room.messages {
                    installSnapshot(ThreadPage(messages: replacement, hasMore: room.hasMore, olderCursor: room.olderCursor, facts: room.facts), forThread: room.threadId, retainPrefix: previous.threadId == room.threadId)
                    merged.messages = messages[room.threadId]
                    clearStream(previous.threadId)
                    if previous.threadId != room.threadId { clearStream(room.threadId) }
                } else {
                    merged.messages = previous.messages
                }
                rooms[index] = merged
            } else {
                rooms.append(room)
                if messages[room.threadId] == nil {
                    installSnapshot(ThreadPage(messages: room.messages ?? [], hasMore: room.hasMore, olderCursor: room.olderCursor, facts: room.facts), forThread: room.threadId, retainPrefix: false)
                }
            }

        case let .roomDeleted(groupId):
            if let index = rooms.firstIndex(where: { $0.id == groupId }) {
                let threadId = rooms[index].threadId
                messages.removeValue(forKey: threadId)
                hasMore.removeValue(forKey: threadId)
                olderCursors.removeValue(forKey: threadId)
                threadAttention.removeValue(forKey: threadId)
                branchVersions.removeValue(forKey: threadId)
                // Same reasoning as a deleted bot: the thread is gone, so the
                // half-written reply streaming into it has nowhere to land.
                clearStream(threadId)
                rooms.remove(at: index)
            }

        case let .notify(notification):
            notifications.append(notification)
            if notifications.count > 100 {
                notifications.removeFirst(notifications.count - 100)
            }

        case let .runtime(event):
            apply(runtime: event)

        case let .screen(botId, png, mime):
            screens[botId] = ScreenFrame(png: png, mime: mime)

        // Nothing to fold: config and provisioning state are not part of
        // this client's job yet.
        case .computer, .config, .unknown:
            break
        }
    }

    /// Live text, before the server has settled it into a `Message`.
    ///
    /// The harness folds provider events into settled messages and also
    /// relays the raw deltas, so a client can have the reply as it is typed
    /// and the authoritative record when the turn ends. Rendering only the
    /// settled message — which is what this did until now — means a long
    /// answer looks like nothing is happening for thirty seconds.
    private mutating func apply(runtime event: RuntimeEvent) {
        switch event.type {
        case "content.delta":
            guard let delta = event.delta, !delta.isEmpty else { return }
            switch event.streamKind {
            case "assistant_text":
                streaming[event.threadId, default: ""] += delta
            case "reasoning_text":
                reasoning[event.threadId, default: ""] += delta
            default:
                // an unknown stream kind is not ours to guess at; dropping it
                // is better than showing thinking as if it were the answer
                break
            }
        case "turn.completed", "turn.failed", "turn.aborted":
            clearStream(event.threadId)
        default:
            break
        }
    }

    /// Forget a bot's screen. Called when the panel closes, so the next one
    /// opens on a live frame rather than on however the desktop looked when
    /// it was last watched.
    public mutating func clearScreen(_ botId: String) {
        screens.removeValue(forKey: botId)
    }

    /// Drop a thread's live text. The settled message that triggers this
    /// already contains every token it held.
    public mutating func clearStream(_ threadId: String) {
        streaming.removeValue(forKey: threadId)
        reasoning.removeValue(forKey: threadId)
    }

    /// Append, unless we already hold it. Replaying a resumed stream can
    /// legitimately deliver a message twice — the cursor is the last frame
    /// *received*, and a frame in flight when the socket dropped arrives
    /// again on reconnect.
    private mutating func append(_ message: Message, to threadId: String) {
        var thread = messages[threadId] ?? []
        if let index = thread.firstIndex(where: { $0.id == message.id }) {
            thread[index] = message
        } else {
            thread.append(message)
        }
        messages[threadId] = thread
    }
}

extension CompanionState {
    /// Commit an authoritative cursor after a cold hydration succeeds.
    public mutating func resetCursor(_ cursor: String) {
        self.cursor = cursor
    }

    /// Advance the cursor to a frame's sequence, keeping the stream id.
    ///
    /// The cursor is `<streamId>:<seq>` and opaque to us except for this:
    /// the id half must be carried forward, because it is what stops the
    /// server replaying a previous run's frames into our state.
    public mutating func advance(to seq: Int?) {
        guard let seq, let cursor, let streamId = cursor.split(separator: ":").first else { return }
        self.cursor = "\(streamId):\(seq)"
    }
}
