// Prints the key that opens Gemini's saved chats, in hex.
// The same Keychain entry holds the key to Gemini's sign-in, which this never prints.
import Foundation
import Security

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data(message.utf8))
  exit(1)
}

/// The fields of one protobuf message: numbers as they are, everything else as bytes.
func fields(_ data: Data) -> [(number: UInt64, varint: UInt64?, bytes: Data?)] {
  var rest = data[...]
  var found: [(number: UInt64, varint: UInt64?, bytes: Data?)] = []
  func varint() -> UInt64? {
    var value: UInt64 = 0
    for shift in stride(from: UInt64(0), to: 64, by: 7) {
      guard let byte = rest.popFirst() else { return nil }
      value |= UInt64(byte & 0x7f) << shift
      if byte & 0x80 == 0 { return value }
    }
    return nil
  }
  while !rest.isEmpty {
    guard let tag = varint() else { return [] }
    switch tag & 7 {
    case 0:
      guard let value = varint() else { return [] }
      found.append((tag >> 3, value, nil))
    case 2:
      guard let length = varint(), length <= UInt64(rest.count) else { return [] }
      found.append((tag >> 3, nil, Data(rest.prefix(Int(length)))))
      rest = rest.dropFirst(Int(length))
    default:
      return []
    }
  }
  return found
}

if isatty(STDOUT_FILENO) == 1 { fail("This prints a key: run it from a program, not in a terminal.") }

var item: CFTypeRef?
let status = SecItemCopyMatching(
  [
    kSecClass: kSecClassGenericPassword,
    kSecAttrService: "Gemini Safe Storage",
    kSecAttrAccount: "Gemini Keys",
    kSecReturnData: true,
  ] as CFDictionary, &item)
guard status == errSecSuccess, let entry = item as? Data else {
  fail(SecCopyErrorMessageString(status, nil) as String? ?? "Keychain error \(status)")
}

let chatKeyID: UInt64 = 2
for case let (_, _, bytes?) in fields(entry) {
  let key = fields(bytes)
  guard key.first(where: { $0.number == 1 })?.varint == chatKeyID,
    let secret = key.compactMap(\.bytes).first(where: { $0.count == 32 })
  else { continue }
  print(secret.map { String(format: "%02x", $0) }.joined())
  exit(0)
}
fail("Gemini's Keychain entry has no key for chats.")
