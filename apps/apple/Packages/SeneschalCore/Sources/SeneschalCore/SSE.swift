import Foundation

/// Incremental server-sent events parser. Feed it lines (without their terminator); it returns the `data` payload of
/// each completed event. Comments (`: keep-alive`), `retry:` and other fields are ignored.
public struct SSEParser: Sendable {
    private var data: [String] = []

    public init() {}

    /// Returns the event's data once a blank line ends it.
    public mutating func feed(line: String) -> String? {
        if line.isEmpty {
            guard !data.isEmpty else { return nil }
            defer { data.removeAll(keepingCapacity: true) }
            return data.joined(separator: "\n")
        }
        if line.hasPrefix(":") { return nil }
        guard line.hasPrefix("data:") else { return nil }
        var value = line.dropFirst(5)
        if value.first == " " { value = value.dropFirst() }
        data.append(String(value))
        return nil
    }
}

/// Splits a byte stream into lines, keeping empty ones (which `AsyncLineSequence` drops and SSE framing needs).
public struct LineSplitter: Sendable {
    private var buffer: [UInt8] = []

    public init() {}

    public mutating func feed(_ byte: UInt8) -> String? {
        if byte == 0x0A {
            if buffer.last == 0x0D { buffer.removeLast() }
            defer { buffer.removeAll(keepingCapacity: true) }
            return String(decoding: buffer, as: UTF8.self)
        }
        buffer.append(byte)
        return nil
    }
}
