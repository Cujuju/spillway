import Foundation

@MainActor
enum DesktopUICache {
    private static let files = FileManager.default
    private static let root = files.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("desktop-ui", isDirectory: true)
    private static let indexName = "index.html"
    private static let scriptName = "app.js"
    private static let styleName = "app.css"
    private static let protectedWrite: Data.WritingOptions = [.atomic, .completeFileProtection]

    static func version(for desktop: UUID) -> String? {
        let folders = try? files.contentsOfDirectory(at: folder(for: desktop), includingPropertiesForKeys: nil)
        return folders?.first { validVersion($0.lastPathComponent) && isComplete($0) }?.lastPathComponent
    }

    static func page(for desktop: UUID, version: String, shell: URL) -> URL? {
        guard validVersion(version) else { return nil }
        let cached = folder(for: desktop).appendingPathComponent(version, isDirectory: true)
        guard isComplete(cached) else { return nil }
        let page = cached.appendingPathComponent(indexName)
        do {
            let bundled = try Data(contentsOf: shell)
            if try Data(contentsOf: page) != bundled {
                try bundled.write(to: page, options: protectedWrite)
            }
            return page
        } catch {
            return nil
        }
    }

    static func store(_ desktop: UUID, version: String, javascript: String, stylesheet: String, shell: URL) throws -> URL {
        guard validVersion(version) else { throw CompanionError.unavailable }
        let desktopFolder = folder(for: desktop)
        let cached = desktopFolder.appendingPathComponent(version, isDirectory: true)
        let temporary = desktopFolder.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: temporary, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: temporary) }
        try Data(contentsOf: shell).write(to: temporary.appendingPathComponent(indexName), options: protectedWrite)
        try Data(javascript.utf8).write(to: temporary.appendingPathComponent(scriptName), options: protectedWrite)
        try Data(stylesheet.utf8).write(to: temporary.appendingPathComponent(styleName), options: protectedWrite)
        if files.fileExists(atPath: cached.path) {
            _ = try files.replaceItemAt(cached, withItemAt: temporary, options: .usingNewMetadataOnly)
        } else {
            try files.moveItem(at: temporary, to: cached)
        }
        for entry in try files.contentsOfDirectory(at: desktopFolder, includingPropertiesForKeys: nil)
            where entry.lastPathComponent != version {
            try files.removeItem(at: entry)
        }
        return cached.appendingPathComponent(indexName)
    }

    static func contains(_ page: URL, desktop: UUID) -> Bool {
        let path = folder(for: desktop).standardizedFileURL.path
        return page.isFileURL && page.standardizedFileURL.path.hasPrefix(path + "/")
    }

    static func remove(_ desktop: UUID) {
        try? files.removeItem(at: folder(for: desktop))
    }

    static func discard(page: URL) {
        let cached = page.deletingLastPathComponent()
        guard validVersion(cached.lastPathComponent) else { return }
        try? files.removeItem(at: cached)
    }

    private static func folder(for desktop: UUID) -> URL {
        root.appendingPathComponent(desktop.uuidString, isDirectory: true)
    }

    private static func validVersion(_ version: String) -> Bool {
        version.range(of: #"\A[0-9a-f]{64}\z"#, options: .regularExpression) != nil
    }

    private static func isComplete(_ folder: URL) -> Bool {
        [indexName, scriptName, styleName].allSatisfy { name in
            let file = folder.appendingPathComponent(name)
            return (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
        }
    }
}
