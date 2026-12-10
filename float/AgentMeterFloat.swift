// AgentMeterFloat: the always-on-top window for the Agent Meter plugin.
//
// It shows every open Claude chat and its agents, and lets the person type a reply to any of them.
// It talks to the plugin only through files in one folder; float/CONTRACT.md is the fixed description
// of those files. Built with plain swiftc by float/build.sh (no Xcode project, no packages).

import AppKit
import Carbon.HIToolbox
import SwiftUI

// MARK: - Where the shared files live

enum Paths {
    /// `AGENT_METER_HOME` replaces `~/.claude/agent-meter`, so tests never touch the real folder.
    static let override: String? = {
        guard let o = ProcessInfo.processInfo.environment["AGENT_METER_HOME"], !o.isEmpty else { return nil }
        return (o as NSString).expandingTildeInPath
    }()

    static let home: URL = {
        if let o = override { return URL(fileURLWithPath: o, isDirectory: true) }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".claude", isDirectory: true)
            .appendingPathComponent("agent-meter", isDirectory: true)
    }()

    static var sessions: URL { home.appendingPathComponent("sessions", isDirectory: true) }
    static var floatFile: URL { home.appendingPathComponent("float.json") }
}

func nowMs() -> Double { (Date().timeIntervalSince1970 * 1000).rounded() }

// MARK: - Limits

enum Limits {
    static let chatStaleMs: Double = 45_000
    static let sessionFileMaxAge: TimeInterval = 86_400
    static let hideFinishedAfterMs: Double = 600_000
    static let replyMaxLength = 4000
    /// A session file that vanishes is kept on screen this long, in case it is only being rewritten.
    static let missingGraceMs: Double = 3_000
    /// An `updatedAt` further ahead of the clock than this is not believed.
    static let clockSlackMs: Double = 60_000
    /// The largest dollar figure the window prints; anything bigger is shown as this.
    static let usdCeiling: Double = 999_999.99
    /// Rows past this many in one list are tucked behind "Show N more" and their robots stand still.
    static let rowCap = 30
}

// MARK: - What a session file holds

enum Status: String {
    case working, waiting, stuck, done, stopped

    var isFinished: Bool { self == .done || self == .stopped }

    var words: String {
        switch self {
        case .working: return "Working"
        case .waiting: return "Waiting"
        case .stuck: return "Might be stuck"
        case .done: return "Finished"
        case .stopped: return "Stopped"
        }
    }
}

struct MainInfo: Equatable {
    var model = ""
    var color = ""
    var status: Status = .waiting
    var say = ""
    var usd: Double = 0
}

struct AgentInfo: Equatable, Identifiable {
    var id: String
    var name: String
    var model: String
    var color: String
    var status: Status
    var stuckWhy: String?
    var say: String
    var usd: Double
    var isEstimate: Bool
    var startedAt: Double?
    var endedAt: Double?
    var canReply: Bool
    /// True when the plugin can stop this agent on request (not a workflow agent).
    var canStop: Bool = false
    var group: String?
    var stage: String?

    var statusLine: String {
        guard status == .stuck else { return status.words }
        switch stuckWhy {
        case "loop": return "Might be stuck · repeating the same step"
        case "quiet": return "Might be stuck · gone quiet"
        default: return status.words
        }
    }
}

struct StageCount: Equatable {
    let name: String
    let done: Int
    let total: Int
}

struct GroupInfo: Equatable {
    let name: String
    /// Live agents first, finished ones after.
    let members: [AgentInfo]
    /// In the order the stages first appear in the session file.
    let stages: [StageCount]

    /// `all` is the group's agents in the order the session file lists them.
    init(name: String, all: [AgentInfo]) {
        self.name = name
        members = all.filter { !$0.status.isFinished } + all.filter { $0.status.isFinished }
        var order: [String] = []
        var counts: [String: (done: Int, total: Int)] = [:]
        for m in all {
            guard let s = m.stage, !s.isEmpty else { continue }
            if counts[s] == nil { order.append(s) }
            let c = counts[s] ?? (0, 0)
            counts[s] = (c.done + (m.status == .done ? 1 : 0), c.total + 1)
        }
        stages = order.map { StageCount(name: $0, done: counts[$0]!.done, total: counts[$0]!.total) }
    }

    var total: Int { members.count }
    var done: Int { members.filter { $0.status == .done }.count }
    var stopped: Int { members.filter { $0.status == .stopped }.count }
    var stuck: Int { members.filter { $0.status == .stuck }.count }
    var working: Int { members.filter { $0.status == .working }.count }
    var usd: Double { members.reduce(0) { $0 + $1.usd } }
    var isEstimate: Bool { members.contains { $0.isEstimate } }
    var isFinished: Bool { members.allSatisfy { $0.status.isFinished } }
    var title: String { "\(name) · \(done) of \(total) done" }

    var status: Status {
        if stuck > 0 { return .stuck }
        if working > 0 { return .working }
        if isFinished { return done > 0 ? .done : .stopped }
        return .waiting
    }

    var color: String { (members.first { !$0.status.isFinished } ?? members.first)?.color ?? "" }

    var stageLine: String {
        stages.map { "\($0.name): \($0.done) of \($0.total)" }.joined(separator: " · ")
    }

    var noteLine: String {
        var parts: [String] = []
        if working > 0 { parts.append("\(working) working") }
        if stuck > 0 { parts.append("\(stuck) might be stuck") }
        if stopped > 0 { parts.append("\(stopped) stopped") }
        return parts.joined(separator: " · ")
    }
}

enum RowItem: Equatable, Identifiable {
    case agent(AgentInfo)
    case group(GroupInfo)

    var id: String {
        switch self {
        case .agent(let a): return "a:" + a.id
        case .group(let g): return "g:" + g.name
        }
    }

    var isFinished: Bool {
        switch self {
        case .agent(let a): return a.status.isFinished
        case .group(let g): return g.isFinished
        }
    }
}

struct Chat: Equatable, Identifiable {
    var id: String
    var label: String
    var folder: String
    var updatedAt: Double
    var sessionUsd: Double
    var agentsUsd: Double
    var main: MainInfo
    var agents: [AgentInfo]
    /// What the window lists under the main chat: single agents and folded groups, old finished ones left out.
    var rows: [RowItem]
    /// The Claude app's own name for this chat ("local_…"), when the chat runs inside the app. Empty otherwise.
    var host: String = ""
    /// When the chat began (ms), as far as its plugin knows; nil when it does not say.
    var since: Double?

    /// The link that brings this chat to the front in the Claude app.
    var openURL: URL? {
        guard host.range(of: "^local_[A-Za-z0-9-]{1,64}$", options: .regularExpression) != nil else { return nil }
        return URL(string: "claude://code/continue?session=\(host)")
    }

    var workingCount: Int {
        (main.status == .working ? 1 : 0) + agents.filter { $0.status == .working }.count
    }

    var stuckCount: Int { agents.filter { $0.status == .stuck }.count }
}

// MARK: - Reading a session file (anything missing or of the wrong kind gets a safe default)

private func jsonString(_ v: Any?) -> String? {
    if let s = v as? String { return s }
    return nil
}

private func jsonNumber(_ v: Any?) -> Double? {
    guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    let d = n.doubleValue
    return d.isFinite ? d : nil
}

private func jsonBool(_ v: Any?) -> Bool? {
    guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
}

/// A name that is safe to use as one folder or file name.
func isSafeName(_ s: String) -> Bool {
    guard !s.isEmpty, s.utf8.count <= 200, !s.hasPrefix(".") else { return false }
    return !s.contains("/") && !s.contains("\\") && !s.contains("\0") && !s.contains(":")
}

extension Chat {
    /// Returns nil for a file that is half-written, not JSON, or not a session at all.
    static func parse(_ data: Data, fallbackId: String, now: Double) -> Chat? {
        guard let obj = try? JSONSerialization.jsonObject(with: data), let d = obj as? [String: Any] else { return nil }
        guard let updatedAt = jsonNumber(d["updatedAt"]) else { return nil }

        var id = fallbackId
        if let s = jsonString(d["sessionId"]), isSafeName(s) { id = s }
        guard isSafeName(id) else { return nil }

        let folder = jsonString(d["folder"]) ?? ""
        var label = (jsonString(d["label"]) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if label.isEmpty { label = folder.isEmpty ? "Claude chat" : folder }

        var main = MainInfo()
        if let m = d["main"] as? [String: Any] {
            main.model = jsonString(m["model"]) ?? ""
            main.color = jsonString(m["color"]) ?? ""
            main.status = jsonString(m["status"]) == "working" ? .working : .waiting
            main.say = jsonString(m["say"]) ?? ""
            main.usd = max(0, jsonNumber(m["usd"]) ?? 0)
        }

        var agents: [AgentInfo] = []
        var seen = Set<String>()
        for (i, raw) in ((d["agents"] as? [Any]) ?? []).enumerated() {
            guard let a = raw as? [String: Any] else { continue }
            let realId = jsonString(a["id"]).flatMap { $0.isEmpty ? nil : $0 }
            let aid = realId ?? "#\(i)"
            guard !seen.contains(aid), aid != "main" else { continue }
            seen.insert(aid)
            var name = (jsonString(a["name"]) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if name.isEmpty { name = "Agent" }
            let group = jsonString(a["group"]).flatMap { $0.isEmpty ? nil : $0 }
            let stage = jsonString(a["stage"]).flatMap { $0.isEmpty ? nil : $0 }
            agents.append(AgentInfo(
                id: aid,
                name: name,
                model: jsonString(a["model"]) ?? "",
                color: jsonString(a["color"]) ?? "",
                status: Status(rawValue: jsonString(a["status"]) ?? "") ?? .waiting,
                stuckWhy: jsonString(a["stuckWhy"]),
                say: jsonString(a["say"]) ?? "",
                usd: max(0, jsonNumber(a["usd"]) ?? 0),
                isEstimate: jsonBool(a["isEstimate"]) ?? false,
                startedAt: jsonNumber(a["startedAt"]),
                endedAt: jsonNumber(a["endedAt"]),
                // Without a real id there is nobody to address, so no reply box.
                canReply: realId != nil && (jsonBool(a["canReply"]) ?? false),
                canStop: realId != nil && (jsonBool(a["canStop"]) ?? false),
                group: group,
                stage: stage
            ))
        }

        return Chat(
            id: id,
            label: label,
            folder: folder,
            updatedAt: updatedAt,
            sessionUsd: max(0, jsonNumber(d["sessionUsd"]) ?? 0),
            agentsUsd: max(0, jsonNumber(d["agentsUsd"]) ?? 0),
            main: main,
            agents: agents,
            rows: buildRows(agents, now: now),
            host: jsonString(d["host"]) ?? "",
            since: jsonNumber(d["since"])
        )
    }

    /// Folds grouped agents into one row each, hides what finished over 10 minutes ago, lists live rows first.
    static func buildRows(_ agents: [AgentInfo], now: Double) -> [RowItem] {
        enum Slot { case single(AgentInfo), group(String) }
        var slots: [Slot] = []
        var members: [String: [AgentInfo]] = [:]
        for a in agents {
            if let g = a.group {
                if members[g] == nil { slots.append(.group(g)) }
                members[g, default: []].append(a)
            } else {
                slots.append(.single(a))
            }
        }

        func isOld(_ endedAt: Double?) -> Bool {
            guard let e = endedAt else { return false }
            return now - e > Limits.hideFinishedAfterMs
        }

        var rows: [RowItem] = []
        for slot in slots {
            switch slot {
            case .single(let a):
                if a.status.isFinished && isOld(a.endedAt) { continue }
                rows.append(.agent(a))
            case .group(let name):
                let all = members[name] ?? []
                // A group goes away as a whole, 10 minutes after its last agent ended, so "5 of 8" stays true.
                if all.allSatisfy({ $0.status.isFinished }) {
                    let ends = all.compactMap { $0.endedAt }
                    if ends.count == all.count, isOld(ends.max()) { continue }
                }
                rows.append(.group(GroupInfo(name: name, all: all)))
            }
        }
        return rows.filter { !$0.isFinished } + rows.filter { $0.isFinished }
    }
}

// MARK: - Words and numbers

/// $0.00 for zero, 3 decimals under $10, 2 from $10 up.
func usd(_ n: Double) -> String {
    if !(n > 0) { return "$0.00" }
    let v = min(n, Limits.usdCeiling)
    // 9.9995 and up would round to "$10.000", so it already counts as ten dollars.
    return v < 9.9995 ? String(format: "$%.3f", v) : String(format: "$%.2f", v)
}

func cost(_ n: Double, estimate: Bool) -> String { (estimate ? "≈ " : "") + usd(n) }

func totalsLine(_ chats: [Chat]) -> String {
    if chats.isEmpty { return "No chats open" }
    let working = chats.reduce(0) { $0 + $1.workingCount }
    let stuck = chats.reduce(0) { $0 + $1.stuckCount }
    let total = chats.reduce(0) { $0 + $1.sessionUsd }
    var parts = ["\(chats.count) \(chats.count == 1 ? "chat" : "chats")", "\(working) working"]
    if stuck > 0 { parts.append("\(stuck) stuck") }
    parts.append(usd(total))
    return parts.joined(separator: " · ")
}

// MARK: - Replies (the outbox)

enum OutboxError: Error {
    case emptyText
    case badAddress
}

enum Outbox {
    private static var lastStamp: Double = 0

    /// Trims the reply and cuts it to 4000 characters (counted the way the plugin's JavaScript counts them).
    static func clean(_ text: String) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard t.utf16.count > Limits.replyMaxLength else { return t }
        var out = ""
        var used = 0
        for ch in t {
            let n = String(ch).utf16.count
            if used + n > Limits.replyMaxLength { break }
            out.append(ch)
            used += n
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Writes one reply file as the contract says: `<name>.tmp` first, then renamed to `<name>.json`.
    @discardableResult
    static func write(home: URL, sessionId: String, to: String, text: String, action: String? = nil) throws -> URL {
        let body = clean(text)
        guard !body.isEmpty else { throw OutboxError.emptyText }
        guard isSafeName(sessionId), !to.isEmpty else { throw OutboxError.badAddress }

        let fm = FileManager.default
        let dir = home.appendingPathComponent("outbox", isDirectory: true)
            .appendingPathComponent(sessionId, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

        // Names sort in the order the replies were typed, even two in the same millisecond.
        var stamp = nowMs()
        if stamp <= lastStamp { stamp = lastStamp + 1 }
        lastStamp = stamp
        let at = Int64(stamp)
        let name = "\(at)-\(String(format: "%08x", UInt32.random(in: 0 ... UInt32.max)))"

        var payload: [String: Any] = ["v": 1, "to": to, "text": body, "at": at]
        // "do" names something other than a reply ("stop"); a plugin too old to know it sends the text instead.
        if let action = action { payload["do"] = action }
        let data = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
        let tmp = dir.appendingPathComponent(name + ".tmp")
        let final = dir.appendingPathComponent(name + ".json")
        do {
            try data.write(to: tmp)
            try fm.moveItem(at: tmp, to: final)
        } catch {
            try? fm.removeItem(at: tmp)
            throw error
        }
        return final
    }
}

// MARK: - The on/off switch (float.json)

enum FloatSwitch {
    /// true or false as written in the file; nil when it is missing or unreadable (the app then stays as it is).
    static func read(_ url: URL = Paths.floatFile) -> Bool? {
        guard let data = try? Data(contentsOf: url),
              let d = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        return jsonBool(d["on"])
    }

    static func write(_ on: Bool, home: URL = Paths.home) {
        let fm = FileManager.default
        try? fm.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let file = home.appendingPathComponent("float.json")
        let tmp = home.appendingPathComponent("float.json.tmp")
        guard let data = "{\"on\": \(on ? "true" : "false")}\n".data(using: .utf8) else { return }
        do {
            try data.write(to: tmp)
            _ = try fm.replaceItemAt(file, withItemAt: tmp)
        } catch {
            try? fm.removeItem(at: tmp)
            try? data.write(to: file, options: .atomic)
        }
    }
}

// MARK: - Today's spend (spend.json)

/// What every chat has cost since midnight. A chat's own figure is its whole life, so the ledger keeps
/// where each chat stood when the day (or the window's sight of it) began and counts only the growth.
struct SpendLedger: Equatable {
    struct Entry: Equatable {
        var base: Double
        var last: Double
        /// Growth counted before the chat's figure started over (a resumed chat counts from zero again).
        var banked: Double = 0
        var today: Double { banked + max(0, last - base) }
    }

    var day = ""
    var sessions: [String: Entry] = [:]
    /// Earlier days' totals, by day name ("2026-12-08").
    var history: [String: Double] = [:]
    /// The day the "over your limit" alert last went off, so it sounds once a day.
    var warnedDay = ""

    static let historyDays = 14

    var today: Double { sessions.values.reduce(0) { $0 + $1.today } }

    static func dayName(_ ms: Double) -> String {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    static func dayStart(_ ms: Double) -> Double {
        Calendar.current.startOfDay(for: Date(timeIntervalSince1970: ms / 1000)).timeIntervalSince1970 * 1000
    }

    /// A new day: yesterday's total goes into the history and every chat starts counting from where it stands.
    mutating func roll(to newDay: String) {
        guard newDay != day else { return }
        if !day.isEmpty {
            let total = today
            // Added, not replaced: a clock or time-zone change can bring the same day round twice.
            if total > 0 { history[day] = (history[day] ?? 0) + total }
        }
        // A chat that cost nothing all of the old day is forgotten; one seen again later counts from that moment.
        sessions = sessions.filter { $0.value.today > 0 }.mapValues { Entry(base: $0.last, last: $0.last) }
        day = newDay
        for old in history.keys.sorted().dropLast(SpendLedger.historyDays) { history[old] = nil }
    }

    /// One chat's figure now. `since` is when the chat began, if its plugin says; `dayStart` is today's midnight.
    mutating func note(id: String, usd: Double, since: Double?, dayStart: Double) {
        let now = max(0, usd)
        guard var e = sessions[id] else {
            // First sight. Only a chat known to have begun today is counted from zero: anything else may have
            // spent its money on an earlier day, so it counts from here on.
            let isNewToday = since.map { $0 >= dayStart } ?? false
            sessions[id] = Entry(base: isNewToday ? 0 : now, last: now)
            return
        }
        if now + 0.0005 < e.last {
            // The figure went down: the chat started over. What it had added today is kept.
            e.banked = e.today
            e.base = now
        }
        e.last = now
        sessions[id] = e
    }

    var yesterday: Double? {
        guard !day.isEmpty, let d = SpendLedger.date(day),
              let y = Calendar(identifier: .gregorian).date(byAdding: .day, value: -1, to: d) else { return nil }
        return history[SpendLedger.dayName(y.timeIntervalSince1970 * 1000)]
    }

    /// Today plus the six days before it.
    var week: Double {
        guard let d = SpendLedger.date(day) else { return today }
        let cal = Calendar(identifier: .gregorian)
        var sum = today
        for back in 1 ... 6 {
            if let y = cal.date(byAdding: .day, value: -back, to: d) {
                sum += history[SpendLedger.dayName(y.timeIntervalSince1970 * 1000)] ?? 0
            }
        }
        return sum
    }

    private static func date(_ name: String) -> Date? {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        // Noon, so adding or taking a day never slips across a clock change.
        return f.date(from: name).map { $0.addingTimeInterval(12 * 3600) }
    }

    // Reading and writing

    static func file(_ home: URL = Paths.home) -> URL { home.appendingPathComponent("spend.json") }

    static func load(_ url: URL = SpendLedger.file()) -> SpendLedger {
        var out = SpendLedger()
        guard let data = try? Data(contentsOf: url),
              let d = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return out }
        let isDay: (String) -> Bool = { $0.range(of: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", options: .regularExpression) != nil }
        if let day = jsonString(d["day"]), isDay(day) { out.day = day }
        if let w = jsonString(d["warnedDay"]), isDay(w) { out.warnedDay = w }
        for (id, raw) in (d["sessions"] as? [String: Any]) ?? [:] {
            guard isSafeName(id), let e = raw as? [String: Any],
                  let base = jsonNumber(e["base"]), let last = jsonNumber(e["last"]) else { continue }
            out.sessions[id] = Entry(base: max(0, base), last: max(0, last), banked: max(0, jsonNumber(e["banked"]) ?? 0))
        }
        for (day, raw) in (d["history"] as? [String: Any]) ?? [:] {
            if isDay(day), let n = jsonNumber(raw), n >= 0 { out.history[day] = n }
        }
        return out
    }

    func save(_ url: URL = SpendLedger.file()) {
        let body: [String: Any] = [
            "v": 1, "day": day, "warnedDay": warnedDay, "history": history,
            "sessions": sessions.mapValues { ["base": $0.base, "last": $0.last, "banked": $0.banked] },
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]) else { return }
        try? data.write(to: url, options: .atomic)
    }
}

/// "Today $12.40 of $20" and how worried to look about it.
enum SpendLevel { case fine, near, over }

func spendLevel(today: Double, limit: Double) -> SpendLevel {
    guard limit > 0 else { return .fine }
    if today >= limit { return .over }
    return today >= limit * 0.8 ? .near : .fine
}

func todayLine(today: Double, limit: Double) -> String {
    let spent = String(format: "$%.2f", min(max(0, today), Limits.usdCeiling))
    return limit > 0 ? "Today \(spent) of $\(Int(limit))" : "Today \(spent)"
}

// MARK: - Alerts (what is worth a sound and a flash)

enum AlertKind: Int, Comparable {
    case finished = 1, stuck, overLimit, needsYou
    static func < (a: AlertKind, b: AlertKind) -> Bool { a.rawValue < b.rawValue }
}

enum Alerts {
    /// What changed between two looks at one chat. `before` is nil the first time the chat is seen: no alert,
    /// since nothing happened while the window was watching.
    static func kind(before: Chat?, after: Chat) -> AlertKind? {
        guard let before = before else { return nil }
        var found: AlertKind?
        func raise(_ k: AlertKind) { found = max(found ?? k, k) }

        if before.main.status == .working && after.main.status == .waiting { raise(.needsYou) }

        let was = Dictionary(before.agents.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var groupsDone = Set<String>()
        for a in after.agents {
            guard let old = was[a.id], old.status != a.status else { continue }
            if a.status == .stuck { raise(.stuck) }
            guard a.status.isFinished, !old.status.isFinished else { continue }
            if let g = a.group { groupsDone.insert(g) } else { raise(.finished) }
        }
        // A big run sounds once, when its last agent ends, not once for every agent in it.
        for g in groupsDone where after.agents.filter({ $0.group == g }).allSatisfy({ $0.status.isFinished }) {
            raise(.finished)
        }
        return found
    }
}

// MARK: - Reading all the chats

struct SessionScan {
    /// Chats read fine and updated in the last 45 seconds.
    var live: [Chat] = []
    /// File names (without .json) that were there but could not be read this time.
    var unreadable = Set<String>()
    /// Chats read fine but not updated for over 45 seconds.
    var stale = Set<String>()
}

enum SessionReader {
    /// Every live chat in the folder. Skips what it cannot read; removes session files older than a day.
    static func load(from dir: URL, now: Double) -> SessionScan {
        var scan = SessionScan()
        let fm = FileManager.default
        let urls = (try? fm.contentsOfDirectory(
            at: dir, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles])) ?? []
        var byId: [String: Chat] = [:]
        for url in urls where url.pathExtension == "json" {
            let changed = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
            if let changed = changed, Date().timeIntervalSince(changed) > Limits.sessionFileMaxAge {
                try? fm.removeItem(at: url)
                continue
            }
            let stem = url.deletingPathExtension().lastPathComponent
            guard let data = try? Data(contentsOf: url), var chat = Chat.parse(data, fallbackId: stem, now: now) else {
                scan.unreadable.insert(stem)
                continue
            }
            if chat.updatedAt > now + Limits.clockSlackMs {
                // A time from the future (wrong unit, changed clock): go by when the file was last written.
                chat.updatedAt = min(now, (changed?.timeIntervalSince1970 ?? 0) * 1000)
            }
            if now - chat.updatedAt > Limits.chatStaleMs {
                scan.stale.insert(chat.id)
                continue
            }
            if let other = byId[chat.id], other.updatedAt >= chat.updatedAt { continue }
            byId[chat.id] = chat
        }
        scan.live = Array(byId.values)
        scan.stale.subtract(byId.keys)
        return scan
    }
}

// MARK: - What the window shows

struct ReplyTarget: Equatable {
    let sessionId: String
    let to: String
    let name: String
    var key: String { sessionId + "|" + to }
}

final class Store: ObservableObject {
    @Published var chats: [Chat] = []
    @Published var collapsed = false
    @Published var reply: ReplyTarget?
    @Published var draft = ""
    @Published var sentKey: String?
    @Published var sendProblem: String?
    @Published var openGroups = Set<String>()
    /// False while the window is hidden or fully covered, so the robots stop moving and cost nothing.
    @Published var windowVisible = false

    var onSetCollapsed: ((Bool) -> Void)?
    var onHide: (() -> Void)?
    var onReplyOpened: (() -> Void)?
    var onReplyClosed: (() -> Void)?
    /// Something worth a sound just happened (the loudest thing, when several did at once).
    var onAlert: ((AlertKind) -> Void)?

    /// Chats with something new to look at, and until when (ms) their card stays lit.
    @Published var flashUntil: [String: Double] = [:]
    @Published var todayUsd: Double = 0
    @Published var dailyLimit: Double = 0
    @Published var soundsOn = true
    @Published var spendHelp = ""
    /// The row whose Stop was pressed once and waits for the second press.
    @Published var stopAsk: String?
    /// Rows told to stop, and until when (ms) they read "Stopping…".
    @Published var stopping: [String: Double] = [:]
    /// The row whose stop could not be written, for a few seconds.
    @Published var stopFailed: String?
    private var stopAskSeq = 0

    var defaults: UserDefaults = .standard
    private var ledger = SpendLedger()
    private var savedLedger = SpendLedger()
    private var ledgerSavedAt: Double = 0
    private var ledgerLoaded = false
    private var alertSeen: [String: Chat] = [:]

    static let limitChoices: [Double] = [0, 5, 10, 20, 50, 100, 200]
    static let flashMs: Double = 8_000

    func loadSettings() {
        soundsOn = defaults.object(forKey: "sounds") == nil ? true : defaults.bool(forKey: "sounds")
        let l = defaults.double(forKey: "dailyLimit")
        dailyLimit = l.isFinite && l > 0 ? l : 0
    }

    func setSounds(_ on: Bool) {
        soundsOn = on
        defaults.set(on, forKey: "sounds")
    }

    func setLimit(_ usd: Double) {
        dailyLimit = max(0, usd)
        defaults.set(dailyLimit, forKey: "dailyLimit")
        // A new limit may be warned about again today.
        if ledger.warnedDay == ledger.day { ledger.warnedDay = "" }
    }

    var spendLevelNow: SpendLevel { spendLevel(today: todayUsd, limit: dailyLimit) }
    var todayText: String { todayLine(today: todayUsd, limit: dailyLimit) }
    var isFlashing: Bool { !flashUntil.isEmpty }

    /// Today's spend from the chats as they stand, and the once-a-day alert for going over the limit.
    private func countSpend(_ live: [Chat], now: Double) -> Bool {
        if !ledgerLoaded {
            ledger = SpendLedger.load()
            savedLedger = ledger
            ledgerLoaded = true
            // Read back on a later day: what the chats spent while the window was shut belongs to no day it
            // can name, so every chat is met afresh and counts from here.
            let today = SpendLedger.dayName(now)
            if ledger.day != today {
                ledger.roll(to: today)
                ledger.sessions = [:]
            }
        }
        ledger.roll(to: SpendLedger.dayName(now))
        let start = SpendLedger.dayStart(now)
        for c in live { ledger.note(id: c.id, usd: c.sessionUsd, since: c.since, dayStart: start) }

        var wentOver = false
        if dailyLimit > 0, ledger.today >= dailyLimit, ledger.warnedDay != ledger.day {
            ledger.warnedDay = ledger.day
            wentOver = true
        }
        let total = ledger.today
        if abs(total - todayUsd) >= 0.005 || (total == 0) != (todayUsd == 0) { todayUsd = total }
        var help = "What all your chats have cost since midnight."
        if let y = ledger.yesterday { help += String(format: " Yesterday $%.2f.", y) }
        help += String(format: " Last 7 days $%.2f.", ledger.week)
        if help != spendHelp { spendHelp = help }

        // Saved when it changed, at most every 5 seconds (at once for a new day or a warning).
        if ledger != savedLedger,
           now - ledgerSavedAt >= 5_000 || ledger.day != savedLedger.day || ledger.warnedDay != savedLedger.warnedDay {
            ledger.save()
            savedLedger = ledger
            ledgerSavedAt = now
        }
        return wentOver
    }

    /// Lights the cards of chats where something happened and says what the loudest thing was.
    private func raiseAlerts(_ byId: [String: Chat], wentOver: Bool, now: Double) {
        var loudest: AlertKind? = wentOver ? .overLimit : nil
        var lit = flashUntil.filter { $0.value > now && byId[$0.key] != nil }
        for (id, c) in byId {
            if let k = Alerts.kind(before: alertSeen[id], after: c) {
                loudest = max(loudest ?? k, k)
                lit[id] = now + Store.flashMs
            }
        }
        alertSeen = byId
        if lit != flashUntil { flashUntil = lit }
        if let k = loudest { onAlert?(k) }

        let rows = Set(byId.values.flatMap { c in
            c.agents.filter { !$0.status.isFinished }.map { c.id + "|" + $0.id }
        })
        let still = stopping.filter { $0.value > now && rows.contains($0.key) }
        if still != stopping { stopping = still }
        if let ask = stopAsk, !rows.contains(ask) { stopAsk = nil }
    }

    /// First press asks "Stop?", the second within a few seconds sends it.
    func pressStop(_ target: ReplyTarget) {
        let key = target.key
        guard stopping[key] == nil else { return }
        if stopFailed == key { stopFailed = nil }
        guard stopAsk == key else {
            stopAskSeq += 1
            let seq = stopAskSeq
            stopAsk = key
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                if self?.stopAskSeq == seq, self?.stopAsk == key { self?.stopAsk = nil }
            }
            return
        }
        stopAsk = nil
        do {
            try Outbox.write(
                home: Paths.home, sessionId: target.sessionId, to: target.to,
                text: "Please stop now, and tell me in one line what you finished.", action: "stop")
            stopping[key] = nowMs() + 20_000
            if reply == target { closeReply() }
        } catch {
            stopFailed = key
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                if self?.stopFailed == key { self?.stopFailed = nil }
            }
        }
    }

    private var order: [String] = []
    private var lastSeen: [String: Chat] = [:]
    private var activity: [String: Double] = [:]
    private var lastGood: [String: Chat] = [:]
    private var missingSince: [String: Double] = [:]

    var totals: String { totalsLine(chats) }

    /// Reads the folder again. Called once a second.
    func refresh() {
        let now = nowMs()
        let scan = SessionReader.load(from: Paths.sessions, now: now)
        var byId: [String: Chat] = [:]
        for c in scan.live {
            byId[c.id] = c
            lastGood[c.id] = c
            missingSince[c.id] = nil
        }
        // One bad read is normal (the plugin may be rewriting the file), so the last good copy stays on
        // screen: until it is 45 seconds old if the file is there but unreadable, a few seconds if it is gone.
        for (id, old) in lastGood where byId[id] == nil {
            var keep = now - old.updatedAt <= Limits.chatStaleMs && !scan.stale.contains(id)
            if keep && !scan.unreadable.contains(id) {
                let since = missingSince[id] ?? now
                missingSince[id] = since
                keep = now - since <= Limits.missingGraceMs
            }
            if keep {
                byId[id] = old
            } else {
                lastGood[id] = nil
                missingSince[id] = nil
            }
        }
        let found = Array(byId.values)

        // "Activity" is the last time a chat's content changed; a plain heartbeat does not count.
        var reorder = Set(byId.keys) != Set(order)
        for c in found {
            var bare = c
            bare.updatedAt = 0
            if let old = lastSeen[c.id] {
                if old != bare { activity[c.id] = now }
                if old.main.status != bare.main.status { reorder = true }
            } else {
                activity[c.id] = c.updatedAt
            }
            lastSeen[c.id] = bare
        }
        for id in lastSeen.keys where byId[id] == nil {
            lastSeen[id] = nil
            activity[id] = nil
        }

        // Rows only change places when a chat opens, closes, or starts or stops working, and never while
        // a reply is being typed, so the list does not jump about under the pointer.
        if reorder && reply == nil {
            order = byId.keys.sorted {
                let a = activity[$0] ?? 0, b = activity[$1] ?? 0
                return a != b ? a > b : $0 < $1
            }
        } else {
            order = order.filter { byId[$0] != nil } + byId.keys.filter { !order.contains($0) }.sorted()
        }

        let next = order.compactMap { byId[$0] }
        if next != chats { chats = next }

        // Only chats read fresh this second count: a copy kept on screen through a bad read says nothing new.
        let wentOver = countSpend(scan.live, now: now)
        raiseAlerts(byId, wentOver: wentOver, now: now)

        if let r = reply, !canStillReply(r, in: byId) { closeReply() }
    }

    private func canStillReply(_ r: ReplyTarget, in byId: [String: Chat]) -> Bool {
        guard let chat = byId[r.sessionId] else { return false }
        if r.to == "main" { return true }
        return chat.agents.contains { $0.id == r.to && $0.canReply }
    }

    func toggleReply(_ target: ReplyTarget) {
        if reply == target {
            closeReply()
            return
        }
        draft = ""
        sendProblem = nil
        reply = target
        onReplyOpened?()
    }

    func closeReply() {
        guard reply != nil else { return }
        reply = nil
        draft = ""
        sendProblem = nil
        onReplyClosed?()
    }

    func send() {
        guard let r = reply else { return }
        guard !Outbox.clean(draft).isEmpty else { return }
        do {
            try Outbox.write(home: Paths.home, sessionId: r.sessionId, to: r.to, text: draft)
        } catch {
            sendProblem = "That didn't send. Please try again."
            return
        }
        let key = r.key
        sentKey = key
        closeReply()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            if self?.sentKey == key { self?.sentKey = nil }
        }
    }

    func toggleGroup(_ key: String) {
        if openGroups.contains(key) { openGroups.remove(key) } else { openGroups.insert(key) }
    }
}

// MARK: - Colours

extension Color {
    /// "#RRGGBB" or "#RGB"; anything else gives the fallback.
    init(hex: String, fallback: Color = Color(red: 0.55, green: 0.6, blue: 0.7)) {
        var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else {
            self = fallback
            return
        }
        self = Color(
            red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}

enum Tint {
    static let brand = Color(hex: "#7CF7E4")
    static let working = Color(hex: "#5EEAD4")
    static let stuck = Color(hex: "#FBBF24")
    static let done = Color(hex: "#4ADE80")
    static let stopped = Color(hex: "#F87171")
    static let waiting = Color(hex: "#94A3B8")

    static func of(_ l: SpendLevel) -> Color {
        switch l {
        case .fine: return Color.secondary
        case .near: return stuck
        case .over: return stopped
        }
    }

    static func of(_ s: Status) -> Color {
        switch s {
        case .working: return working
        case .stuck: return stuck
        case .done: return done
        case .stopped: return stopped
        case .waiting: return waiting
        }
    }
}

// MARK: - The robot face

struct RobotFace: View {
    let color: Color
    let status: Status
    var size: CGFloat = 22
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.robotsMove) private var robotsMove

    var body: some View {
        Group {
            if status == .working && !reduceMotion && robotsMove {
                TimelineView(.periodic(from: .now, by: 0.2)) { ctx in
                    face(ctx.date.timeIntervalSinceReferenceDate)
                }
            } else {
                face(nil)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func face(_ time: Double?) -> some View {
        Canvas { g, canvasSize in
            let u = canvasSize.width / 24
            func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect {
                CGRect(x: x * u, y: y * u, width: w * u, height: h * u)
            }
            func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * u, y: y * u) }
            func line(_ a: CGPoint, _ b: CGPoint) -> Path {
                var p = Path()
                p.move(to: a)
                p.addLine(to: b)
                return p
            }
            let stroke = StrokeStyle(lineWidth: 1.5 * u, lineCap: .round, lineJoin: .round)

            let head: Color
            switch status {
            case .working: head = color
            case .stuck: head = Tint.stuck
            case .waiting: head = Tint.waiting
            case .done, .stopped: head = color.opacity(0.65)
            }
            let dark = Color.black.opacity(0.7)

            var bob: CGFloat = 0
            var blink = false
            if let t = time {
                bob = CGFloat(sin(t * 2 * .pi / 1.4)) * 0.9 * u
                blink = t.truncatingRemainder(dividingBy: 3.2) < 0.2
            }
            g.translateBy(x: 0, y: bob)

            // Antenna, ears, head.
            g.stroke(line(point(12, 3.6), point(12, 7)), with: .color(head), style: stroke)
            g.fill(Path(ellipseIn: rect(10.3, 1.4, 3.4, 3.4)), with: .color(head))
            g.fill(Path(roundedRect: rect(1.2, 11, 2.2, 5), cornerRadius: 1 * u), with: .color(head.opacity(0.8)))
            g.fill(Path(roundedRect: rect(20.6, 11, 2.2, 5), cornerRadius: 1 * u), with: .color(head.opacity(0.8)))
            g.fill(Path(roundedRect: rect(3.2, 6.6, 17.6, 14.2), cornerRadius: 4.6 * u), with: .color(head))

            // Eyes.
            let eyeY: CGFloat = 12.4
            for x in [8.4, 15.6] as [CGFloat] {
                switch status {
                case .working where blink, .waiting:
                    g.stroke(line(point(x - 1.7, eyeY + 0.3), point(x + 1.7, eyeY + 0.3)), with: .color(dark), style: stroke)
                case .working, .stuck:
                    g.fill(Path(ellipseIn: rect(x - 2.1, eyeY - 2.1, 4.2, 4.2)), with: .color(.white))
                    g.fill(Path(ellipseIn: rect(x - 1, eyeY - 1, 2, 2)), with: .color(dark))
                case .done:
                    var p = Path()
                    p.move(to: point(x - 1.7, eyeY + 0.8))
                    p.addQuadCurve(to: point(x + 1.7, eyeY + 0.8), control: point(x, eyeY - 2.2))
                    g.stroke(p, with: .color(dark), style: stroke)
                case .stopped:
                    g.stroke(line(point(x - 1.4, eyeY - 1.4), point(x + 1.4, eyeY + 1.4)), with: .color(dark), style: stroke)
                    g.stroke(line(point(x + 1.4, eyeY - 1.4), point(x - 1.4, eyeY + 1.4)), with: .color(dark), style: stroke)
                }
            }

            // Mouth.
            var mouth = Path()
            if status == .done {
                mouth.move(to: point(9.4, 16.6))
                mouth.addQuadCurve(to: point(14.6, 16.6), control: point(12, 19))
            } else {
                mouth.move(to: point(9.8, 17.3))
                mouth.addLine(to: point(14.2, 17.3))
            }
            g.stroke(mouth, with: .color(dark), style: StrokeStyle(lineWidth: 1.2 * u, lineCap: .round))

            // A small badge says how it ended, or that it may need help.
            let badge = rect(14.4, 14.4, 9.6, 9.6)
            switch status {
            case .done:
                g.fill(Path(ellipseIn: badge), with: .color(Tint.done))
                var tick = Path()
                tick.move(to: point(16.8, 19.4))
                tick.addLine(to: point(18.6, 21.2))
                tick.addLine(to: point(21.8, 17.4))
                g.stroke(tick, with: .color(.black.opacity(0.8)), style: stroke)
            case .stopped:
                g.fill(Path(ellipseIn: badge), with: .color(Tint.stopped))
                g.stroke(line(point(17.3, 17.3), point(21.1, 21.1)), with: .color(.white), style: stroke)
                g.stroke(line(point(21.1, 17.3), point(17.3, 21.1)), with: .color(.white), style: stroke)
            case .stuck:
                g.fill(Path(ellipseIn: badge), with: .color(.black.opacity(0.85)))
                g.draw(
                    Text("?").font(.system(size: 8 * u, weight: .heavy, design: .rounded)).foregroundColor(Tint.stuck),
                    at: point(19.2, 19.2))
            case .working, .waiting:
                break
            }
        }
    }
}

/// Off while the window is hidden or covered, and for rows far down a very long list.
private struct RobotsMoveKey: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    var robotsMove: Bool {
        get { self[RobotsMoveKey.self] }
        set { self[RobotsMoveKey.self] = newValue }
    }
}

/// The robot for the menu bar: one colour, so macOS tints it for light and dark bars.
func menuBarRobot() -> NSImage {
    let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
        NSColor.black.setFill()
        NSColor.black.setStroke()
        let antenna = NSBezierPath()
        antenna.move(to: NSPoint(x: 9, y: 2.8))
        antenna.line(to: NSPoint(x: 9, y: 5.5))
        antenna.lineWidth = 1.3
        antenna.stroke()
        NSBezierPath(ovalIn: NSRect(x: 7.6, y: 0.8, width: 2.8, height: 2.8)).fill()
        NSBezierPath(roundedRect: NSRect(x: 0.6, y: 8.4, width: 1.8, height: 4), xRadius: 0.8, yRadius: 0.8).fill()
        NSBezierPath(roundedRect: NSRect(x: 15.6, y: 8.4, width: 1.8, height: 4), xRadius: 0.8, yRadius: 0.8).fill()
        // Head with the eyes and mouth cut out of it.
        let head = NSBezierPath(roundedRect: NSRect(x: 2.6, y: 5, width: 12.8, height: 10.6), xRadius: 3.4, yRadius: 3.4)
        head.append(NSBezierPath(ovalIn: NSRect(x: 4.9, y: 7.6, width: 3, height: 3)))
        head.append(NSBezierPath(ovalIn: NSRect(x: 10.1, y: 7.6, width: 3, height: 3)))
        head.append(NSBezierPath(roundedRect: NSRect(x: 6.6, y: 12.2, width: 4.8, height: 1.2), xRadius: 0.6, yRadius: 0.6))
        head.windingRule = .evenOdd
        head.fill()
        return true
    }
    image.isTemplate = true
    image.accessibilityDescription = "Agent Meter"
    return image
}

// MARK: - Dragging the window by its background

/// An empty area that moves the window when dragged and, optionally, does something when just clicked.
struct DragArea: NSViewRepresentable {
    var onClick: (() -> Void)?

    func makeNSView(context: Context) -> DragNSView {
        let v = DragNSView()
        v.onClick = onClick
        return v
    }

    func updateNSView(_ v: DragNSView, context: Context) { v.onClick = onClick }
}

final class DragNSView: NSView {
    var onClick: (() -> Void)?
    private var down: NSEvent?
    private var dragging = false

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }

    override func mouseDown(with event: NSEvent) {
        down = event
        dragging = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard !dragging, let d = down else { return }
        let dx = event.locationInWindow.x - d.locationInWindow.x
        let dy = event.locationInWindow.y - d.locationInWindow.y
        if dx * dx + dy * dy > 9 {
            dragging = true
            window?.performDrag(with: d)
        }
    }

    override func mouseUp(with event: NSEvent) {
        if !dragging, down != nil { onClick?() }
        down = nil
        dragging = false
    }
}

// MARK: - The views

struct RootView: View {
    @EnvironmentObject var store: Store

    var body: some View {
        Group {
            if store.collapsed { PillView() } else { FullView() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(DragArea())
        // A dark wash over the blur keeps the text readable on top of bright windows.
        .background(Color(red: 0.075, green: 0.082, blue: 0.10))
        .overlay(
            RoundedRectangle(cornerRadius: Look.corner, style: .continuous)
                .strokeBorder(store.isFlashing ? Tint.brand.opacity(0.9) : Color.white.opacity(0.14), lineWidth: store.isFlashing ? 2 : 1)
                .animation(.easeInOut(duration: 0.25), value: store.isFlashing)
                .allowsHitTesting(false)
        )
        .environment(\.colorScheme, .dark)
        .environment(\.robotsMove, store.windowVisible)
    }
}

enum Look {
    static let corner: CGFloat = 14
    static let defaultSize = NSSize(width: 420, height: 580)
    static let minSize = NSSize(width: 260, height: 130)
    static let pillSize = NSSize(width: 340, height: 42)
}

struct PillView: View {
    @EnvironmentObject var store: Store

    var body: some View {
        HStack(spacing: 8) {
            RobotFace(color: Tint.brand, status: store.chats.contains { $0.workingCount > 0 } ? .working : .waiting, size: 20)
            Text(store.totals)
                .font(.system(size: 14, weight: .medium))
                .monospacedDigit()
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 4)
            Image(systemName: "chevron.down")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // One area on top: a click opens the full window again, a drag moves the bar.
        .overlay(DragArea(onClick: { store.onSetCollapsed?(false) }))
        .help("Click to open the full window. Drag to move it.")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Agent Meter. \(store.totals). Click to open.")
    }
}

struct FullView: View {
    @EnvironmentObject var store: Store

    var body: some View {
        VStack(spacing: 0) {
            HeaderView()
            Divider().opacity(0.5)
            if store.chats.isEmpty {
                VStack(spacing: 8) {
                    RobotFace(color: Tint.waiting, status: .waiting, size: 34)
                    Text("No Claude chats are open.")
                        .font(.system(size: 14))
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .allowsHitTesting(false)
            } else {
                ScrollViewReader { proxy in
                    ScrollView(.vertical) {
                        // Lazy: chats scrolled out of view are not built, so their robots cost nothing.
                        LazyVStack(spacing: 8) {
                            ForEach(store.chats) { chat in
                                ChatCard(chat: chat)
                            }
                        }
                        .padding(8)
                    }
                    .onChange(of: store.reply) { target in
                        // Bring the reply box into view when it opens near the bottom edge.
                        guard target != nil else { return }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                            withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo(ReplyBox.scrollId) }
                        }
                    }
                }
            }
        }
    }
}

struct HeaderView: View {
    @EnvironmentObject var store: Store

    var body: some View {
        HStack(spacing: 8) {
            RobotFace(color: Tint.brand, status: store.chats.contains { $0.workingCount > 0 } ? .working : .waiting, size: 24)
                .allowsHitTesting(false)
            VStack(alignment: .leading, spacing: 1) {
                Text("Agent Meter")
                    .font(.system(size: 15, weight: .semibold))
                Text(store.totals)
                    .font(.system(size: 13))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Text(store.todayText)
                    .font(.system(size: 13, weight: store.spendLevelNow == .fine ? .regular : .semibold))
                    .monospacedDigit()
                    .foregroundStyle(Tint.of(store.spendLevelNow))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
            // Clicks fall through to the drag area behind, so the window moves by its title.
            .allowsHitTesting(false)
            Spacer(minLength: 4)
            SettingsMenu()
            HeaderButton(symbol: "chevron.up", help: "Shrink to a small bar") { store.onSetCollapsed?(true) }
            HeaderButton(symbol: "xmark", help: "Hide this window. Control+Option+M brings it back.") { store.onHide?() }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(DragArea())
    }
}

/// The gear: sounds on or off, and the daily limit.
struct SettingsMenu: View {
    @EnvironmentObject var store: Store

    var body: some View {
        Menu {
            Toggle("Sounds", isOn: Binding(get: { store.soundsOn }, set: { store.setSounds($0) }))
            Picker("Daily limit", selection: Binding(get: { store.dailyLimit }, set: { store.setLimit($0) })) {
                ForEach(Store.limitChoices, id: \.self) { v in
                    Text(v > 0 ? "$\(Int(v)) a day" : "No limit").tag(v)
                }
            }
        } label: {
            Image(systemName: store.soundsOn ? "gearshape.fill" : "bell.slash.fill")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(.secondary)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(width: 22, height: 22)
        .background(Circle().fill(Color.white.opacity(0.1)))
        .help("Sounds and daily limit. " + store.spendHelp)
        .accessibilityLabel("Sounds and daily limit")
    }
}

struct HeaderButton: View {
    let symbol: String
    let help: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(.secondary)
                .frame(width: 22, height: 22)
                .background(Circle().fill(Color.white.opacity(0.1)))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
    }
}

/// "Show 12 more agents" / "Show fewer" under a very long list.
struct MoreRow: View {
    let hidden: Int
    let open: Bool
    let action: () -> Void

    var body: some View {
        Text(open ? "Show fewer" : "Show \(hidden) more \(hidden == 1 ? "agent" : "agents")")
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture(perform: action)
            .accessibilityAddTraits(.isButton)
    }
}

struct ChatCard: View {
    @EnvironmentObject var store: Store
    let chat: Chat

    /// "Show everything" for this chat; kept with the open groups (a group key always has a name after the bar).
    private var allKey: String { chat.id + "|" }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(chat.label)
                    .font(.system(size: 14, weight: .semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .layoutPriority(1)
                if !chat.folder.isEmpty && chat.folder != chat.label {
                    Text(chat.folder)
                        .font(.system(size: 13))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer(minLength: 4)
                Text(usd(chat.sessionUsd))
                    .font(.system(size: 13, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .fixedSize()
                    .layoutPriority(2)
            }
            .padding(.horizontal, 6)
            .padding(.bottom, 2)
            .contentShape(Rectangle())
            .onTapGesture(count: 2) { if let u = chat.openURL { NSWorkspace.shared.open(u) } }
            .help(chat.openURL == nil ? "" : "Double-click to open this chat in Claude.")

            PersonRow(
                target: ReplyTarget(sessionId: chat.id, to: "main", name: "the main chat"),
                name: "Main chat",
                model: chat.main.model,
                color: Color(hex: chat.main.color, fallback: Tint.brand),
                status: chat.main.status,
                statusLine: chat.main.status == .working ? "Working" : "Waiting for you",
                costText: usd(chat.main.usd),
                say: chat.main.say,
                canReply: true
            )

            // A very long list shows its first rows (live ones come first) and tucks the rest away.
            let showAll = store.openGroups.contains(allKey)
            let shown = showAll ? chat.rows : Array(chat.rows.prefix(Limits.rowCap))
            ForEach(Array(shown.enumerated()), id: \.element.id) { i, row in
                Group {
                    switch row {
                    case .agent(let a):
                        AgentRow(sessionId: chat.id, agent: a)
                    case .group(let g):
                        GroupRow(sessionId: chat.id, group: g)
                    }
                }
                .transformEnvironment(\.robotsMove) { if i >= Limits.rowCap { $0 = false } }
            }
            if chat.rows.count > Limits.rowCap {
                MoreRow(hidden: chat.rows.count - Limits.rowCap, open: showAll) { store.toggleGroup(allKey) }
            }
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(lit ? 0.14 : 0.085)))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Tint.brand.opacity(lit ? 0.95 : 0), lineWidth: 2)
                .allowsHitTesting(false)
        )
        .animation(.easeInOut(duration: 0.25), value: lit)
    }

    /// True for a few seconds after something happened in this chat.
    private var lit: Bool { store.flashUntil[chat.id] != nil }
}

struct AgentRow: View {
    let sessionId: String
    let agent: AgentInfo
    var small = false

    var body: some View {
        PersonRow(
            target: ReplyTarget(sessionId: sessionId, to: agent.id, name: agent.name),
            name: agent.name,
            model: agent.model,
            color: Color(hex: agent.color),
            status: agent.status,
            statusLine: agent.statusLine,
            costText: cost(agent.usd, estimate: agent.isEstimate),
            say: agent.say,
            canReply: agent.canReply,
            canStop: agent.canStop && !agent.status.isFinished,
            small: small
        )
        .opacity(agent.status.isFinished ? 0.8 : 1)
    }
}

/// One row: the main chat or one agent. A click opens the reply box when it can be replied to.
struct PersonRow: View {
    @EnvironmentObject var store: Store
    let target: ReplyTarget
    let name: String
    let model: String
    let color: Color
    let status: Status
    let statusLine: String
    let costText: String
    let say: String
    let canReply: Bool
    var canStop = false
    var small = false

    private var askingStop: Bool { store.stopAsk == target.key }
    private var isStopping: Bool { store.stopping[target.key] != nil }
    private var replying: Bool { store.reply == target }
    private var justSent: Bool { store.sentKey == target.key }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .top, spacing: 8) {
                RobotFace(color: color, status: status, size: small ? 18 : 22)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(name)
                            .font(.system(size: small ? 13 : 14, weight: .medium))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                        Text(costText)
                            .font(.system(size: 13))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                            .fixedSize()
                    }
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        Text(statusLine)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(Tint.of(status))
                            .lineLimit(1)
                        if !model.isEmpty {
                            Text(model)
                                .font(.system(size: 12.5))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        if canStop && store.stopFailed == target.key {
                            Text("Didn't stop. Try again")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(Tint.stopped)
                                .fixedSize()
                        }
                        if canStop && isStopping {
                            Text("Stopping…")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(Tint.stopped)
                                .fixedSize()
                        } else if canStop {
                            Button {
                                store.pressStop(target)
                            } label: {
                                Group {
                                    if askingStop {
                                        Text("Stop?")
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(Color.white)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(Capsule().fill(Tint.stopped.opacity(0.85)))
                                    } else {
                                        Image(systemName: "stop.circle.fill")
                                            .font(.system(size: 14))
                                            .foregroundStyle(Tint.stopped.opacity(0.85))
                                            .frame(width: 20, height: 18)
                                    }
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .fixedSize()
                            .help(askingStop ? "Click again to stop \(target.name)" : "Stop \(target.name)")
                            .accessibilityLabel(askingStop ? "Confirm stopping \(target.name)" : "Stop \(target.name)")
                        }
                        if justSent {
                            Text("Sent ✓")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(Tint.done)
                                .fixedSize()
                        } else if canReply {
                            Image(systemName: replying ? "xmark" : "arrowshape.turn.up.left.fill")
                                .font(.system(size: 10.5))
                                .foregroundStyle(replying ? AnyShapeStyle(.secondary) : AnyShapeStyle(.secondary))
                        }
                    }
                    if !say.isEmpty {
                        Text(say)
                            .font(.system(size: 13))
                            .foregroundStyle(Color.white.opacity(0.88))
                            .lineLimit(6)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 1)
                    }
                }
            }
            .contentShape(Rectangle())
            .onTapGesture {
                if canReply { store.toggleReply(target) }
            }
            .help(canReply ? "Click to reply to \(target.name)" : "")
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(canReply ? .isButton : [])

            if replying {
                ReplyBox(target: target).id(ReplyBox.scrollId)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(Color.white.opacity(replying ? 0.07 : 0))
        )
    }
}

struct ReplyBox: View {
    static let scrollId = "reply-box"
    @EnvironmentObject var store: Store
    let target: ReplyTarget
    @FocusState private var focused: Bool

    private var canSend: Bool { !Outbox.clean(store.draft).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .bottom, spacing: 6) {
                TextField("Reply to \(target.name)…", text: $store.draft, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(size: 14))
                    .lineLimit(1 ... 4)
                    .focused($focused)
                    .accessibilityLabel("Reply to \(target.name)")
                Button {
                    store.send()
                } label: {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.system(size: 18))
                        .foregroundStyle(canSend ? AnyShapeStyle(Tint.brand) : AnyShapeStyle(.secondary))
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .help("Send (Enter)")
                .accessibilityLabel("Send")
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.black.opacity(0.3)))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(Tint.brand.opacity(0.5), lineWidth: 1)
            )
            Text(store.sendProblem ?? "Enter sends · Esc cancels")
                .font(.system(size: 12))
                .foregroundStyle(store.sendProblem == nil ? AnyShapeStyle(.secondary) : AnyShapeStyle(Tint.stopped))
                .padding(.leading, 2)
        }
        .onAppear {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { focused = true }
        }
        .onChange(of: store.draft) { text in
            // Never let a reply grow past what the plugin accepts.
            if text.utf16.count > Limits.replyMaxLength {
                var cut = text
                while cut.utf16.count > Limits.replyMaxLength { cut.removeLast() }
                store.draft = cut
            }
        }
    }
}

struct GroupRow: View {
    @EnvironmentObject var store: Store
    let sessionId: String
    let group: GroupInfo

    private var key: String { sessionId + "|" + group.name }
    private var allKey: String { key + "|all members" }
    private var open: Bool { store.openGroups.contains(key) }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .top, spacing: 8) {
                RobotFace(color: Color(hex: group.color), status: group.status, size: 22)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(group.title)
                            .font(.system(size: 14, weight: .medium))
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 4)
                        Text(cost(group.usd, estimate: group.isEstimate))
                            .font(.system(size: 13))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                            .fixedSize()
                        Image(systemName: open ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 10)
                    }
                    ProgressLine(done: group.done, stopped: group.stopped, total: group.total)
                    if !group.stageLine.isEmpty {
                        Text(group.stageLine)
                            .font(.system(size: 12.5))
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    if !group.noteLine.isEmpty {
                        Text(group.noteLine)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(Tint.of(group.status))
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .contentShape(Rectangle())
            .onTapGesture { store.toggleGroup(key) }
            .help(open ? "Click to fold these agents away" : "Click to see each agent")
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)

            if open {
                VStack(alignment: .leading, spacing: 0) {
                    let showAll = store.openGroups.contains(allKey)
                    let shown = showAll ? group.members : Array(group.members.prefix(Limits.rowCap))
                    ForEach(Array(shown.enumerated()), id: \.element.id) { i, member in
                        AgentRow(sessionId: sessionId, agent: member, small: true)
                            .transformEnvironment(\.robotsMove) { if i >= Limits.rowCap { $0 = false } }
                    }
                    if group.members.count > Limits.rowCap {
                        MoreRow(hidden: group.members.count - Limits.rowCap, open: showAll) { store.toggleGroup(allKey) }
                    }
                }
                .padding(.leading, 14)
            }
        }
        .opacity(group.isFinished ? 0.8 : 1)
    }
}

struct ProgressLine: View {
    let done: Int
    let stopped: Int
    let total: Int

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let doneW = total > 0 ? w * CGFloat(done) / CGFloat(total) : 0
            let stoppedW = total > 0 ? w * CGFloat(stopped) / CGFloat(total) : 0
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.14))
                HStack(spacing: 0) {
                    Rectangle().fill(Tint.done).frame(width: doneW)
                    Rectangle().fill(Tint.stopped).frame(width: stoppedW)
                }
            }
            .clipShape(Capsule())
        }
        .frame(height: 3)
        .accessibilityHidden(true)
    }
}

// MARK: - The window

final class FloatPanel: NSPanel {
    /// Switched off for a moment to hand the keyboard back to the app the person was typing in.
    var allowKey = true
    override var canBecomeKey: Bool { allowKey }
    override var canBecomeMain: Bool { false }
}

/// Lets a click act on the window straight away, without first having to "wake" it.
final class FirstMouseHostingView<Content: View>: NSHostingView<Content> {
    required init(rootView: Content) { super.init(rootView: rootView) }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}

private var hotKeyAction: (() -> Void)?

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let store = Store()
    private var panel: FloatPanel!
    private var effect: NSVisualEffectView!
    private var statusItem: NSStatusItem!
    private var timer: Timer?
    private var keyMonitor: Any?
    private var hotKeyRef: EventHotKeyRef?
    private var expandedSize = Look.defaultSize
    private var restoring = true

    /// Tests use their own saved window position, so they never move the real window.
    private let defaults: UserDefaults = {
        if Paths.override != nil, let d = UserDefaults(suiteName: "com.agentmeter.float.test") { return d }
        return UserDefaults.standard
    }()

    private var debug: Bool { ProcessInfo.processInfo.environment["AGENT_METER_DEBUG"] != nil }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // The switch already says "off": there is nothing to show.
        if FloatSwitch.read() == false {
            NSApp.terminate(nil)
            return
        }
        try? FileManager.default.createDirectory(
            at: Paths.home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

        buildPanel()
        buildStatusItem()
        installHotKey()
        installKeyMonitor()

        store.onSetCollapsed = { [weak self] c in self?.setCollapsed(c) }
        store.onHide = { [weak self] in self?.hideWindow() }
        store.onReplyOpened = { [weak self] in self?.panel.makeKey() }
        store.onReplyClosed = { [weak self] in self?.giveKeyboardBack() }
        store.onAlert = { [weak self] kind in self?.play(kind) }
        store.defaults = defaults
        store.loadSettings()

        store.refresh()
        restoreFrame()
        restoring = false
        applyDebugState()
        panel.orderFrontRegardless()
        syncVisible()
        if debug {
            FileHandle.standardError.write("window \(panel.windowNumber) level \(panel.level.rawValue)\n".data(using: .utf8)!)
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                guard let self = self else { return }
                let f = self.panel.frame
                FileHandle.standardError.write(
                    "after 2s: level \(self.panel.level.rawValue) seen \(self.store.windowVisible) chats \(self.store.chats.count) reply \(self.store.reply?.to ?? "-") frame \(Int(f.minX)),\(Int(f.minY)) \(Int(f.width))x\(Int(f.height))\n"
                        .data(using: .utf8)!)
            }
        }

        let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.everySecond() }
        t.tolerance = 0.1
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    private func everySecond() {
        if FloatSwitch.read() == false {
            NSApp.terminate(nil)
            return
        }
        store.refresh()
    }

    // MARK: Window

    private func buildPanel() {
        let p = FloatPanel(
            contentRect: NSRect(origin: .zero, size: Look.defaultSize),
            styleMask: [.borderless, .nonactivatingPanel, .resizable],
            backing: .buffered, defer: false)
        // Above normal windows and other apps' floating palettes, on every desktop and over full-screen apps.
        // The level is set after isFloatingPanel, which would otherwise put it back to the ordinary floating level.
        p.isFloatingPanel = true
        p.level = .statusBar
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        p.hidesOnDeactivate = false
        p.becomesKeyOnlyIfNeeded = true
        p.isMovableByWindowBackground = false
        p.isReleasedWhenClosed = false
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.animationBehavior = .none
        p.appearance = NSAppearance(named: .darkAqua)
        p.minSize = Look.minSize
        p.title = "Agent Meter"

        let fx = NSVisualEffectView(frame: NSRect(origin: .zero, size: Look.defaultSize))
        fx.material = .hudWindow
        fx.blendingMode = .behindWindow
        fx.state = .active
        fx.wantsLayer = true
        fx.layer?.cornerRadius = Look.corner
        fx.layer?.cornerCurve = .continuous
        fx.layer?.masksToBounds = true

        let host = FirstMouseHostingView(rootView: RootView().environmentObject(store))
        host.sizingOptions = []
        host.frame = fx.bounds
        host.autoresizingMask = [.width, .height]
        fx.addSubview(host)

        p.contentView = fx
        panel = p
        effect = fx

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(frameChanged), name: NSWindow.didMoveNotification, object: p)
        nc.addObserver(self, selector: #selector(frameChanged), name: NSWindow.didResizeNotification, object: p)
        nc.addObserver(self, selector: #selector(syncVisible), name: NSWindow.didChangeOcclusionStateNotification, object: p)
    }

    /// Tells the views whether anyone can see the window, so the robots only move when they can be seen.
    @objc private func syncVisible() {
        let visible = panel.isVisible && panel.occlusionState.contains(.visible)
        if store.windowVisible != visible { store.windowVisible = visible }
    }

    /// Moves (and if need be shrinks) a frame so all of it is on the screen it mostly sits on.
    private func keptOnScreen(_ frame: NSRect, near anchor: NSRect? = nil) -> NSRect {
        let probe = anchor ?? frame
        func overlap(_ s: NSScreen) -> CGFloat {
            let hit = s.frame.intersection(probe)
            return hit.isNull ? 0 : hit.width * hit.height
        }
        guard let screen = NSScreen.screens.max(by: { overlap($0) < overlap($1) }) ?? NSScreen.main else { return frame }
        let area = screen.visibleFrame
        var f = frame
        f.size.width = min(f.width, area.width)
        f.size.height = min(f.height, area.height)
        f.origin.x = min(max(f.minX, area.minX), area.maxX - f.width)
        f.origin.y = min(max(f.minY, area.minY), area.maxY - f.height)
        return f
    }

    @objc private func frameChanged() {
        guard !restoring else { return }
        saveFrame()
        panel.invalidateShadow()
    }

    /// Saved as the full-size window, top-left corner pinned, whether or not it is shrunk right now.
    private func saveFrame() {
        let f = panel.frame
        let size = store.collapsed ? expandedSize : f.size
        let full = NSRect(x: f.minX, y: f.maxY - size.height, width: size.width, height: size.height)
        defaults.set(NSStringFromRect(full), forKey: "frame.v2")
        defaults.set(store.collapsed, forKey: "collapsed")
    }

    private func restoreFrame() {
        var frame = NSRect.zero
        if let s = defaults.string(forKey: "frame.v2") { frame = NSRectFromString(s) }
        frame.size.width = max(frame.width, Look.minSize.width)
        frame.size.height = max(frame.height, Look.minSize.height)

        let onScreen = NSScreen.screens.contains { screen in
            let hit = screen.visibleFrame.intersection(frame)
            return hit.width >= 60 && hit.height >= 30
        }
        if defaults.string(forKey: "frame.v2") == nil || !onScreen {
            let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
            frame = NSRect(
                x: area.maxX - Look.defaultSize.width - 20, y: area.maxY - Look.defaultSize.height - 20,
                width: Look.defaultSize.width, height: Look.defaultSize.height)
        }
        frame = keptOnScreen(frame)
        expandedSize = frame.size
        panel.setFrame(frame, display: true)
        if defaults.bool(forKey: "collapsed") { setCollapsed(true) }
    }

    private func setCollapsed(_ collapse: Bool) {
        guard collapse != store.collapsed else { return }
        let was = restoring
        restoring = true
        let f = panel.frame
        var size: NSSize
        if collapse {
            expandedSize = f.size
            size = Look.pillSize
            panel.styleMask.remove(.resizable)
            panel.minSize = size
        } else {
            size = expandedSize
            panel.styleMask.insert(.resizable)
            panel.minSize = Look.minSize
        }
        store.collapsed = collapse
        effect.layer?.cornerRadius = collapse ? 12 : Look.corner
        // The top-left corner stays where it is, unless opening up there would run off the screen.
        var next = NSRect(x: f.minX, y: f.maxY - size.height, width: size.width, height: size.height)
        if !collapse { next = keptOnScreen(next, near: f) }
        panel.setFrame(next, display: true)
        panel.invalidateShadow()
        restoring = was
        if !restoring { saveFrame() }
        if collapse { store.closeReply() }
    }

    private func showWindow() {
        panel.orderFrontRegardless()
        syncVisible()
    }

    private func hideWindow() {
        store.closeReply()
        panel.orderOut(nil)
        syncVisible()
    }

    private func toggleWindow() {
        if panel.isVisible { hideWindow() } else { showWindow() }
    }

    /// After a reply is sent or cancelled, typing goes back to the app the person was in.
    private func giveKeyboardBack() {
        guard panel.isKeyWindow else { return }
        panel.makeFirstResponder(nil)
        let visible = panel.isVisible
        panel.allowKey = false
        panel.orderOut(nil)
        if visible { panel.orderFrontRegardless() }
        panel.allowKey = true
        syncVisible()
    }

    // MARK: Sounds

    private var lastSoundAt: Double = 0
    private var lastSoundKind: AlertKind = .finished

    /// One short system sound for what just happened; never two on top of each other.
    private func play(_ kind: AlertKind) {
        guard store.soundsOn else { return }
        // A test run stays quiet unless it asks for sound.
        if Paths.override != nil && ProcessInfo.processInfo.environment["AGENT_METER_SOUND"] == nil { return }
        let now = nowMs()
        // A louder thing right after a quieter one is still heard.
        guard now - lastSoundAt >= 1_500 || kind > lastSoundKind else { return }
        lastSoundAt = now
        lastSoundKind = kind
        let name: String
        switch kind {
        case .needsYou: name = "Glass"
        case .finished: name = "Pop"
        case .stuck, .overLimit: name = "Purr"
        }
        NSSound(named: NSSound.Name(name))?.play()
    }

    // MARK: Menu bar

    private func buildStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        guard let button = statusItem.button else { return }
        button.image = menuBarRobot()
        button.toolTip = "Agent Meter: click to show or hide the window (Control+Option+M)"
        button.target = self
        button.action = #selector(statusClicked)
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    }

    @objc private func statusClicked() {
        let event = NSApp.currentEvent
        let wantsMenu = event?.type == .rightMouseUp || (event?.modifierFlags.contains(.control) ?? false)
            || (event?.modifierFlags.contains(.option) ?? false)
        if wantsMenu {
            statusItem.menu = buildMenu()
            statusItem.button?.performClick(nil)
            statusItem.menu = nil
        } else {
            toggleWindow()
        }
    }

    private func buildMenu() -> NSMenu {
        let menu = NSMenu()
        let toggle = NSMenuItem(
            title: panel.isVisible ? "Hide window" : "Show window", action: #selector(menuToggle), keyEquivalent: "m")
        toggle.keyEquivalentModifierMask = [.control, .option]
        toggle.target = self
        menu.addItem(toggle)
        menu.addItem(.separator())
        let sounds = NSMenuItem(title: "Sounds", action: #selector(menuSounds), keyEquivalent: "")
        sounds.target = self
        sounds.state = store.soundsOn ? .on : .off
        menu.addItem(sounds)
        let limit = NSMenuItem(title: "Daily limit", action: nil, keyEquivalent: "")
        let limits = NSMenu()
        for v in Store.limitChoices {
            let item = NSMenuItem(title: v > 0 ? "$\(Int(v)) a day" : "No limit", action: #selector(menuLimit(_:)), keyEquivalent: "")
            item.target = self
            item.tag = Int(v)
            item.state = store.dailyLimit == v ? .on : .off
            limits.addItem(item)
        }
        limit.submenu = limits
        menu.addItem(limit)
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Quit Agent Meter window", action: #selector(menuQuit), keyEquivalent: "")
        quit.target = self
        menu.addItem(quit)
        return menu
    }

    @objc private func menuToggle() { toggleWindow() }

    @objc private func menuSounds() { store.setSounds(!store.soundsOn) }

    @objc private func menuLimit(_ sender: NSMenuItem) { store.setLimit(Double(sender.tag)) }

    @objc private func menuQuit() {
        // "Off" is written first, so the plugin does not start the window again.
        FloatSwitch.write(false)
        NSApp.terminate(nil)
    }

    // MARK: Keys

    /// Control+Option+M from anywhere. This kind of shortcut needs no special permission.
    private func installHotKey() {
        hotKeyAction = { [weak self] in self?.toggleWindow() }
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, _ in
                DispatchQueue.main.async { hotKeyAction?() }
                return noErr
            }, 1, &spec, nil, nil)
        let id = EventHotKeyID(signature: OSType(0x41_4D_46_4C), id: 1)  // "AMFL"
        let status = RegisterEventHotKey(
            UInt32(kVK_ANSI_M), UInt32(controlKey | optionKey), id, GetApplicationEventTarget(), 0, &hotKeyRef)
        if status != noErr && debug {
            FileHandle.standardError.write("hotkey not registered (\(status))\n".data(using: .utf8)!)
        }
    }

    /// Enter sends, Esc cancels, and the usual copy and paste keys work while a reply is being typed.
    private func installKeyMonitor() {
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self = self, event.window === self.panel, self.store.reply != nil else { return event }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let composing = (self.panel.firstResponder as? NSTextView)?.hasMarkedText() ?? false

            if event.keyCode == UInt16(kVK_Escape) && !composing {
                self.store.closeReply()
                return nil
            }
            let isReturn = event.keyCode == UInt16(kVK_Return) || event.keyCode == UInt16(kVK_ANSI_KeypadEnter)
            if isReturn && !composing && flags.isDisjoint(with: [.shift, .option, .control, .command]) {
                self.store.send()
                return nil
            }
            if flags.contains(.command), let ch = event.charactersIgnoringModifiers?.lowercased() {
                let action: Selector?
                switch ch {
                case "v": action = #selector(NSText.paste(_:))
                case "c": action = #selector(NSText.copy(_:))
                case "x": action = #selector(NSText.cut(_:))
                case "a": action = #selector(NSText.selectAll(_:))
                case "z": action = flags.contains(.shift) ? Selector(("redo:")) : Selector(("undo:"))
                default: action = nil
                }
                if let a = action, NSApp.sendAction(a, to: nil, from: self) { return nil }
            }
            return event
        }
    }

    // MARK: Testing aid

    /// `AGENT_METER_DEBUG=pill`, `groups`, `hide` (after 3 s), `low`, `reply:<sessionId>:<to>` or `send:<text>` (after a reply:) opens the
    /// window in that state for a check. Comma-separated; `1` just prints the window number.
    private func applyDebugState() {
        guard let d = ProcessInfo.processInfo.environment["AGENT_METER_DEBUG"] else { return }
        for part in d.split(separator: ",") {
            if part == "pill" { setCollapsed(true) }
            if part == "full" { setCollapsed(false) }
            if part == "hide" { DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.hideWindow() } }
            if part == "low" {
                // Drops the small bar to the bottom edge of its screen, then opens it, to check it stays on screen.
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
                    guard let self = self, let area = self.panel.screen?.visibleFrame else { return }
                    self.setCollapsed(true)
                    self.panel.setFrameOrigin(NSPoint(x: self.panel.frame.minX, y: area.minY + 10))
                    self.setCollapsed(false)
                }
            }
            if part == "groups" {
                for chat in store.chats {
                    for case .group(let g) in chat.rows { store.openGroups.insert(chat.id + "|" + g.name) }
                }
            }
            if part.hasPrefix("reply:") {
                let bits = part.split(separator: ":", maxSplits: 2).map(String.init)
                if bits.count == 3, let chat = store.chats.first(where: { $0.id == bits[1] }) {
                    let name = bits[2] == "main" ? "the main chat" : chat.agents.first { $0.id == bits[2] }?.name
                    if let name = name { store.toggleReply(ReplyTarget(sessionId: bits[1], to: bits[2], name: name)) }
                }
            }
            if part.hasPrefix("send:"), store.reply != nil {
                store.draft = String(part.dropFirst(5))
                store.send()
            }
        }
    }
}

// MARK: - Only one window at a time

private var instanceLock: Int32 = -1

/// False when another copy is already running for the same folder.
func takeInstanceLock() -> Bool {
    var buf = [CChar](repeating: 0, count: 1024)
    let n = confstr(_CS_DARWIN_USER_TEMP_DIR, &buf, buf.count)
    let dir = n > 0 ? String(cString: buf) : NSTemporaryDirectory()
    // One lock per folder, so a test folder and the real one do not block each other.
    var hash: UInt64 = 0xcbf2_9ce4_8422_2325
    for byte in Paths.home.resolvingSymlinksInPath().path.utf8 {
        hash = (hash ^ UInt64(byte)) &* 0x0000_0100_0000_01b3
    }
    let path = (dir as NSString).appendingPathComponent("agent-meter-float-\(String(hash, radix: 16)).lock")
    let fd = open(path, O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else { return true }
    if flock(fd, LOCK_EX | LOCK_NB) != 0 {
        close(fd)
        return false
    }
    instanceLock = fd
    return true
}

// MARK: - Self-test (no window): `AgentMeterFloat --self-test [fixtures folder]`

enum SelfTest {
    static func run(_ args: [String]) -> Int32 {
        var failures = 0
        func check(_ ok: Bool, _ what: String) {
            print((ok ? "ok    " : "FAIL  ") + what)
            if !ok { failures += 1 }
        }
        let fm = FileManager.default
        let now = nowMs()

        // 1. The sample session files decode.
        if let i = args.firstIndex(of: "--self-test"), i + 1 < args.count {
            let dir = URL(fileURLWithPath: args[i + 1], isDirectory: true).appendingPathComponent("sessions")
            let files = ((try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [])
                .filter { $0.pathExtension == "json" }
                .sorted { $0.lastPathComponent < $1.lastPathComponent }
            check(!files.isEmpty, "found sample session files in \(dir.path)")
            for f in files {
                let stem = f.deletingPathExtension().lastPathComponent
                let chat = (try? Data(contentsOf: f)).flatMap { Chat.parse($0, fallbackId: stem, now: now) }
                check(chat != nil, "decodes \(f.lastPathComponent)")
                if let c = chat {
                    check(c.id == stem, "  session id matches the file name (\(c.id))")
                    check(!c.label.isEmpty, "  has a label: \(c.label)")
                    print("        \(c.agents.count) agents, \(c.rows.count) rows, \(usd(c.sessionUsd))")
                }
            }
        } else {
            print("note  no fixtures folder given; skipping the sample files")
        }

        // 2. Bad files are skipped, odd fields are tolerated.
        check(Chat.parse(Data("{\"v\":1,\"sessionId\":\"x\",\"upd".utf8), fallbackId: "x", now: now) == nil, "half-written file is skipped")
        check(Chat.parse(Data("[1,2,3]".utf8), fallbackId: "x", now: now) == nil, "non-session JSON is skipped")
        check(Chat.parse(Data(), fallbackId: "x", now: now) == nil, "empty file is skipped")
        let odd = """
        {"v":9,"sessionId":"../../etc","updatedAt":\(Int64(now)),"label":7,"folder":"Shop","surprise":{"a":[1]},
         "main":{"status":"dancing","usd":"lots"},
         "agents":[42,{"id":"a1","status":"flying","usd":-3,"extra":true},{"name":"No id","canReply":true},{"id":"a1"}]}
        """
        let oddChat = Chat.parse(Data(odd.utf8), fallbackId: "safe-id", now: now)
        check(oddChat != nil, "unknown and wrong-typed fields are tolerated")
        check(oddChat?.id == "safe-id", "an unsafe session id falls back to the file name")
        check(oddChat?.label == "Shop", "a missing label falls back to the folder")
        check(oddChat?.agents.count == 2, "bad and repeated agents are dropped")
        check(oddChat?.agents.first?.status == .waiting, "an unknown status shows as waiting")
        check(oddChat?.agents.last?.canReply == false, "an agent with no id gets no reply box")

        // 3. Groups fold, old finished agents hide, live ones come first.
        func agent(_ id: String, _ status: Status, group: String? = nil, stage: String? = nil, endedAgo: Double? = nil) -> AgentInfo {
            AgentInfo(id: id, name: id, model: "", color: "#8B7CF6", status: status, stuckWhy: nil, say: "", usd: 0.1,
                      isEstimate: false, startedAt: nil, endedAt: endedAgo.map { now - $0 }, canReply: true, group: group, stage: stage)
        }
        var crew: [AgentInfo] = []
        for i in 0 ..< 8 { crew.append(agent("g\(i)", i < 5 ? .done : .working, group: "Big run", stage: i < 4 ? "Build" : "Review", endedAgo: i < 5 ? 5000 : nil)) }
        let rows = Chat.buildRows([agent("old", .done, endedAgo: 11 * 60_000), agent("fresh", .done, endedAgo: 60_000)] + crew + [agent("live", .working)], now: now)
        check(rows.count == 3, "a finished agent is hidden 10 minutes after it ended")
        if case .group(let g)? = rows.first {
            check(g.title == "Big run · 5 of 8 done", "group row reads \"\(g.title)\"")
            check(g.stageLine == "Build: 4 of 4 · Review: 1 of 4", "stage line reads \"\(g.stageLine)\"")
        } else {
            check(false, "the live group is listed first")
        }
        check(rows.last?.id == "a:fresh", "finished agents are listed after live ones")
        let doneCrew = (0 ..< 3).map { agent("d\($0)", .done, group: "Old run", endedAgo: 20 * 60_000) }
        check(Chat.buildRows(doneCrew, now: now).isEmpty, "a finished group is hidden 10 minutes after its last agent")

        // 4. Money.
        check(usd(0) == "$0.00", "usd(0) = \(usd(0))")
        check(usd(0.08) == "$0.080", "usd(0.08) = \(usd(0.08))")
        check(usd(4.21) == "$4.210", "usd(4.21) = \(usd(4.21))")
        check(usd(12.5) == "$12.50", "usd(12.5) = \(usd(12.5))")
        check(cost(0.5, estimate: true) == "≈ $0.500", "estimates get a leading ≈")
        check(usd(9.9996) == "$10.00", "usd(9.9996) = \(usd(9.9996))")
        check(usd(1e308).count <= 12, "a huge figure stays short: \(usd(1e308))")

        // 4b. Odd times: a far-future updatedAt goes by the file's own time; an unreadable file is reported.
        let scanDir = fm.temporaryDirectory.appendingPathComponent("agent-meter-scan-\(UUID().uuidString)", isDirectory: true)
        try? fm.createDirectory(at: scanDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: scanDir) }
        try? Data("{\"sessionId\":\"future\",\"updatedAt\":\(Int64(now) * 1000)}".utf8).write(to: scanDir.appendingPathComponent("future.json"))
        try? Data("{\"sessionId\":\"half\",\"upd".utf8).write(to: scanDir.appendingPathComponent("half.json"))
        try? Data("{\"sessionId\":\"old\",\"updatedAt\":\(Int64(now) - 60_000)}".utf8).write(to: scanDir.appendingPathComponent("old.json"))
        let scan = SessionReader.load(from: scanDir, now: nowMs())
        check(scan.live.map { $0.id } == ["future"] && (scan.live.first?.updatedAt ?? .infinity) <= nowMs(),
              "a time from the future is replaced by the file's own time")
        try? fm.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -120)], ofItemAtPath: scanDir.appendingPathComponent("future.json").path)
        check(SessionReader.load(from: scanDir, now: nowMs()).live.isEmpty, "and such a file still goes stale after 45 seconds")
        check(scan.unreadable == ["half"], "a half-written file is reported as unreadable, not as closed")
        check(scan.stale == ["old"], "a chat quiet for over 45 seconds is reported as stale")

        // 5. A reply lands in the outbox exactly as the contract says.
        let home = fm.temporaryDirectory.appendingPathComponent("agent-meter-selftest-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: home) }
        do {
            let first = try Outbox.write(home: home, sessionId: "abc", to: "main", text: "  hello there \n")
            let second = try Outbox.write(home: home, sessionId: "abc", to: "a1", text: String(repeating: "x", count: 5000))
            let dir = home.appendingPathComponent("outbox/abc")
            let names = try fm.contentsOfDirectory(atPath: dir.path).sorted()
            check(names.count == 2 && names.allSatisfy { $0.hasSuffix(".json") }, "two .json files and no leftover .tmp: \(names)")
            check(names.first == first.lastPathComponent && names.last == second.lastPathComponent, "file names sort in the order sent")
            check(first.lastPathComponent.range(of: "^[0-9]{13}-[0-9a-f]{8}\\.json$", options: .regularExpression) != nil,
                  "file name is <ms>-<random>.json: \(first.lastPathComponent)")
            let one = try JSONSerialization.jsonObject(with: Data(contentsOf: first)) as? [String: Any] ?? [:]
            check(one["v"] as? Int == 1 && one["to"] as? String == "main", "reply has v 1 and to \"main\"")
            check(one["text"] as? String == "hello there", "reply text is trimmed")
            check(abs(((one["at"] as? NSNumber)?.doubleValue ?? 0) - now) < 5000, "reply has the time it was sent")
            check(Set(one.keys) == ["v", "to", "text", "at"], "reply has exactly the four fields")
            let two = try JSONSerialization.jsonObject(with: Data(contentsOf: second)) as? [String: Any] ?? [:]
            check(two["to"] as? String == "a1" && (two["text"] as? String)?.utf16.count == 4000, "a long reply is cut to 4000 characters")
        } catch {
            check(false, "writing a reply: \(error)")
        }
        var refused = false
        do { try Outbox.write(home: home, sessionId: "abc", to: "main", text: "   \n ") } catch { refused = true }
        check(refused, "an empty reply is not sent")
        refused = false
        do { try Outbox.write(home: home, sessionId: "../abc", to: "main", text: "hi") } catch { refused = true }
        check(refused, "a reply cannot be written outside the outbox")

        // 5b. A stop is a reply file with one more field, so an older plugin still passes the words on.
        do {
            let stop = try Outbox.write(home: home, sessionId: "abc", to: "a1", text: "Please stop now.", action: "stop")
            let d = try JSONSerialization.jsonObject(with: Data(contentsOf: stop)) as? [String: Any] ?? [:]
            check(d["do"] as? String == "stop" && d["to"] as? String == "a1" && d["text"] as? String == "Please stop now.",
                  "a stop names the agent and says do: stop")
        } catch {
            check(false, "writing a stop: \(error)")
        }
        let stoppable = Chat.parse(Data("{\"updatedAt\":1,\"agents\":[{\"id\":\"a1\",\"canStop\":true},{\"canStop\":true},{\"id\":\"a2\"}]}".utf8), fallbackId: "s", now: now)
        check(stoppable?.agents.map { $0.canStop } == [true, false, false], "only an agent with an id that says so can be stopped")

        // 5c. Today's spend counts growth since midnight, not a chat's whole life.
        var led = SpendLedger()
        let noon = 1_765_300_000_000.0
        let midnight = SpendLedger.dayStart(noon)
        led.roll(to: "2026-12-09")
        led.note(id: "new", usd: 2, since: midnight + 1000, dayStart: midnight)
        led.note(id: "old", usd: 40, since: midnight - 5000, dayStart: midnight)
        led.note(id: "unknown", usd: 7, since: nil, dayStart: midnight)
        check(abs(led.today - 2) < 1e-9, "a chat begun today counts in full; older or unknown ones count from now: \(led.today)")
        led.note(id: "old", usd: 41.5, since: midnight - 5000, dayStart: midnight)
        led.note(id: "new", usd: 3, since: midnight + 1000, dayStart: midnight)
        check(abs(led.today - 4.5) < 1e-9, "growth is added: \(led.today)")
        led.note(id: "new", usd: 0.25, since: midnight + 1000, dayStart: midnight)
        led.note(id: "new", usd: 1.25, since: midnight + 1000, dayStart: midnight)
        check(abs(led.today - 5.5) < 1e-9, "a chat whose figure starts over keeps what it had added: \(led.today)")
        led.roll(to: "2026-12-10")
        check(led.today == 0 && abs((led.history["2026-12-09"] ?? 0) - 5.5) < 1e-9 && abs((led.yesterday ?? 0) - 5.5) < 1e-9,
              "a new day starts at zero and remembers yesterday")
        check(led.sessions["unknown"] == nil && led.sessions["old"] != nil, "a chat that cost nothing all day is forgotten")
        led.note(id: "old", usd: 42, since: midnight - 5000, dayStart: midnight + 86_400_000)
        check(abs(led.today - 0.5) < 1e-9 && abs(led.week - 6) < 1e-9, "the next day counts only its own growth: \(led.today), week \(led.week)")
        for i in 0 ..< 20 { led.history[String(format: "2026-11-%02d", i + 1)] = 1 }
        led.roll(to: "2026-12-11")
        check(led.history.count == SpendLedger.historyDays, "only the last \(SpendLedger.historyDays) days are kept")
        let ledFile = home.appendingPathComponent("spend.json")
        led.warnedDay = "2026-12-11"
        led.save(ledFile)
        check(SpendLedger.load(ledFile) == led, "the ledger reads back as it was written")
        try? Data("{\"day\":\"../x\",\"sessions\":{\"../a\":{\"base\":1,\"last\":2},\"ok\":{\"base\":\"x\"}},\"history\":[1]}".utf8).write(to: ledFile)
        check(SpendLedger.load(ledFile) == SpendLedger(), "a damaged ledger is read as empty")
        check(spendLevel(today: 5, limit: 0) == .fine && spendLevel(today: 7.9, limit: 10) == .fine
            && spendLevel(today: 8, limit: 10) == .near && spendLevel(today: 10, limit: 10) == .over, "near at 80% of the limit, over at 100%")
        check(todayLine(today: 12.4, limit: 20) == "Today $12.40 of $20" && todayLine(today: 0, limit: 0) == "Today $0.00",
              "today line reads \"\(todayLine(today: 12.4, limit: 20))\"")

        // 5d. Alerts: only for what changed while watching.
        func chat(main: Status, _ list: [AgentInfo]) -> Chat {
            Chat(id: "c", label: "c", folder: "", updatedAt: now, sessionUsd: 0, agentsUsd: 0,
                 main: MainInfo(model: "", color: "", status: main, say: "", usd: 0), agents: list, rows: [])
        }
        check(Alerts.kind(before: nil, after: chat(main: .waiting, [agent("a", .done)])) == nil, "a chat seen for the first time makes no sound")
        check(Alerts.kind(before: chat(main: .working, []), after: chat(main: .waiting, [])) == .needsYou, "the main chat going quiet means it is your turn")
        check(Alerts.kind(before: chat(main: .waiting, []), after: chat(main: .waiting, [])) == nil, "nothing changed, no alert")
        check(Alerts.kind(before: chat(main: .working, [agent("a", .working)]), after: chat(main: .working, [agent("a", .done)])) == .finished, "an agent finishing is an alert")
        check(Alerts.kind(before: chat(main: .working, [agent("a", .working)]), after: chat(main: .working, [agent("a", .stuck)])) == .stuck, "an agent getting stuck is an alert")
        check(Alerts.kind(before: chat(main: .working, [agent("a", .working)]), after: chat(main: .waiting, [agent("a", .done)])) == .needsYou, "your turn outranks an agent finishing")
        check(Alerts.kind(before: chat(main: .working, []), after: chat(main: .working, [agent("a", .done)])) == nil, "an agent first seen already finished makes no sound")
        let half = [agent("g1", .working, group: "Run"), agent("g2", .working, group: "Run")]
        let one = [agent("g1", .done, group: "Run"), agent("g2", .working, group: "Run")]
        let both = [agent("g1", .done, group: "Run"), agent("g2", .stopped, group: "Run")]
        check(Alerts.kind(before: chat(main: .working, half), after: chat(main: .working, one)) == nil, "a big run stays quiet while agents are still going")
        check(Alerts.kind(before: chat(main: .working, one), after: chat(main: .working, both)) == .finished, "and sounds once when its last agent ends")

        // 6. The on/off switch.
        check(FloatSwitch.read(home.appendingPathComponent("float.json")) == nil, "a missing float.json means \"stay as you are\"")
        FloatSwitch.write(false, home: home)
        check(FloatSwitch.read(home.appendingPathComponent("float.json")) == false, "float.json off is read back as off")
        FloatSwitch.write(true, home: home)
        check(FloatSwitch.read(home.appendingPathComponent("float.json")) == true, "float.json on is read back as on")

        print(failures == 0 ? "self-test passed" : "self-test FAILED (\(failures))")
        return failures == 0 ? 0 : 1
    }
}

// MARK: - Start

let arguments = CommandLine.arguments
if arguments.contains("--self-test") {
    exit(SelfTest.run(arguments))
}
if arguments.contains("--version") {
    print(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev")
    exit(0)
}
if !takeInstanceLock() {
    FileHandle.standardError.write("The Agent Meter window is already running.\n".data(using: .utf8)!)
    exit(0)
}

let application = NSApplication.shared
let appDelegate = AppDelegate()
application.delegate = appDelegate
application.setActivationPolicy(.accessory)
application.run()
