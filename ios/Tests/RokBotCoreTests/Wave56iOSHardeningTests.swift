import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave56AsyncMockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, [String: String], Data)

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (status, headers, data) = try await handler(request)
        let response = HTTPURLResponse(
            url: request.url ?? URL(string: "http://rokbot-unit-test.invalid")!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (data, response)
    }
}

@Suite("Wave 56 iOS Hardening Tests")
struct Wave56iOSHardeningTests {
    @MainActor
    private func makeSession(
        transport: HTTPTransport
    ) throws -> AppSessionViewModel {
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://rokbot-unit-test.invalid"),
            token: String(repeating: "t", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return session
    }

    @Test("ChatViewModel.isInsideTemporaryDirectory resolves /var vs /private/var symlinks and rejects external paths")
    func tempDirectorySymlinkResolution() throws {
        let fm = FileManager.default
        let resolvedTempDir = fm.temporaryDirectory.resolvingSymlinksInPath().standardizedFileURL
        let rawTempDir = fm.temporaryDirectory.standardizedFileURL

        let pickedInResolved = resolvedTempDir.appendingPathComponent("picked-\(UUID().uuidString).jpg")
        let pickedInRaw = rawTempDir.appendingPathComponent("picked-\(UUID().uuidString).jpg")
        let nestedPicked = resolvedTempDir
            .appendingPathComponent("nested-\(UUID().uuidString)", isDirectory: true)
            .appendingPathComponent("picked-item.png")

        #expect(ChatViewModel.isInsideTemporaryDirectory(pickedInResolved) == true)
        #expect(ChatViewModel.isInsideTemporaryDirectory(pickedInRaw) == true)
        #expect(ChatViewModel.isInsideTemporaryDirectory(nestedPicked) == true)

        // If the host uses /private/var <-> /var symlink, verify explicit /var vs /private/var parity too.
        if resolvedTempDir.path.hasPrefix("/private/var/") {
            let varAliasPath = String(resolvedTempDir.path.dropFirst("/private".count))
            let varAliasURL = URL(fileURLWithPath: varAliasPath).appendingPathComponent("picked-alias.jpg")
            #expect(ChatViewModel.isInsideTemporaryDirectory(varAliasURL) == true)
        }

        // Sibling directory sharing temp root prefix name must NOT match.
        let siblingDir = resolvedTempDir.deletingLastPathComponent()
            .appendingPathComponent(resolvedTempDir.lastPathComponent + "-sibling", isDirectory: true)
        let siblingFile = siblingDir.appendingPathComponent("keep.jpg")
        #expect(ChatViewModel.isInsideTemporaryDirectory(siblingFile) == false)

        // Non-file URLs must return false.
        #expect(ChatViewModel.isInsideTemporaryDirectory(URL(string: "https://example.com/picked.jpg")!) == false)
    }

    @MainActor
    @Test("ChatViewModel addAttachment(copyToTemp: false) tracks and deletes temporary-directory files on removeAttachment, clearDraft, sendMessage, and deinit")
    func tempFilesWithCopyToTempFalseAreCleanedUpAcrossLifecycle() async throws {
        let fm = FileManager.default
        let resolvedTempDir = fm.temporaryDirectory.resolvingSymlinksInPath().standardizedFileURL

        // External non-temp directory to confirm non-temp files with copyToTemp: false are NEVER deleted.
        let externalDir = resolvedTempDir.deletingLastPathComponent()
            .appendingPathComponent("rokbot-w56-external-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: externalDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: externalDir) }

        let transport = Wave56AsyncMockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("/attachments/upload") {
                return (200, [:], Data(#"{"committedPath":"/attachments/ok.jpg"}"#.utf8))
            }
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }
        let session = try makeSession(transport: transport)
        let vm = ChatViewModel(agentId: "bot-w56", session: session)

        // 1. removeAttachment deletes temp file added with copyToTemp: false (even via resolved /private/var path)
        let pickedA = resolvedTempDir.appendingPathComponent("picked-\(UUID().uuidString).jpg")
        try Data("img-a".utf8).write(to: pickedA)
        vm.addAttachment(fileURL: pickedA, filename: "photo-a.jpg", mimeType: "image/jpeg", copyToTemp: false)
        for _ in 0..<100 {
            if vm.attachments.first?.isUploaded == true && vm.activeUploadTaskCountForTesting == 0 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(vm.attachments.count == 1)
        #expect(fm.fileExists(atPath: pickedA.path) == true)
        vm.removeAttachment(id: vm.attachments[0].id)
        #expect(fm.fileExists(atPath: pickedA.path) == false)

        // 2. clearDraft deletes temp file added with copyToTemp: false
        let pickedB = fm.temporaryDirectory.appendingPathComponent("picked-\(UUID().uuidString).jpg")
        try Data("img-b".utf8).write(to: pickedB)
        vm.addAttachment(fileURL: pickedB, filename: "photo-b.jpg", mimeType: "image/jpeg", copyToTemp: false)
        for _ in 0..<100 {
            if vm.attachments.first?.isUploaded == true && vm.activeUploadTaskCountForTesting == 0 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(fm.fileExists(atPath: pickedB.path) == true)
        await vm.clearDraft()
        #expect(fm.fileExists(atPath: pickedB.path) == false)

        // 3. sendMessage deletes temp file added with copyToTemp: false, while keeping non-temp copyToTemp: false file
        let pickedC = fm.temporaryDirectory.appendingPathComponent("picked-\(UUID().uuidString).jpg")
        let externalFile = externalDir.appendingPathComponent("user-doc.txt")
        try Data("img-c".utf8).write(to: pickedC)
        try Data("user-doc".utf8).write(to: externalFile)

        vm.addAttachment(fileURL: pickedC, filename: "photo-c.jpg", mimeType: "image/jpeg", copyToTemp: false)
        vm.addAttachment(fileURL: externalFile, filename: "user-doc.txt", mimeType: "text/plain", copyToTemp: false)
        for _ in 0..<100 {
            if vm.attachments.count == 2 &&
                vm.attachments.allSatisfy(\.isUploaded) &&
                vm.activeUploadTaskCountForTesting == 0 {
                break
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(vm.attachments.count == 2)
        await vm.sendMessage()
        #expect(fm.fileExists(atPath: pickedC.path) == false)
        #expect(fm.fileExists(atPath: externalFile.path) == true)

        // 4. deinit mid-upload deletes temp file added with copyToTemp: false
        let uploadStarted = OSAllocatedUnfairLock<Bool>(initialState: false)
        let slowTransport = Wave56AsyncMockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("/attachments/upload") {
                uploadStarted.withLock { $0 = true }
                try await Task.sleep(nanoseconds: 5_000_000_000)
                return (200, [:], Data(#"{"committedPath":"/attachments/ok.jpg"}"#.utf8))
            }
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }
        let slowSession = try makeSession(transport: slowTransport)
        let pickedD = fm.temporaryDirectory.appendingPathComponent("picked-\(UUID().uuidString).jpg")
        try Data("img-d".utf8).write(to: pickedD)

        @MainActor
        func startUploadAndDropVM() async -> Bool {
            let scopedVM = ChatViewModel(agentId: "bot-w56-deinit", session: slowSession)
            scopedVM.addAttachment(fileURL: pickedD, filename: "photo-d.jpg", mimeType: "image/jpeg", copyToTemp: false)
            for _ in 0..<100 {
                if uploadStarted.withLock({ $0 }) {
                    return true
                }
                try? await Task.sleep(nanoseconds: 10_000_000)
            }
            return false
        }

        let started = await startUploadAndDropVM()
        #expect(started == true)
        for _ in 0..<50 {
            if !fm.fileExists(atPath: pickedD.path) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(fm.fileExists(atPath: pickedD.path) == false)
    }

    @Test("AvatarCropMath.maxSourceBytes bounded off-main file read rejects >25 MiB pre-read and cleans up temp file in defer")
    func avatarMaxSourceBytesBoundedFileCheckAndCleanup() async throws {
        #expect(AvatarCropMath.maxSourceBytes == 25 * 1024 * 1024)

        let fm = FileManager.default
        let validURL = fm.temporaryDirectory.appendingPathComponent("picked-w56-valid-\(UUID().uuidString).jpg")
        let validPayload = Data(repeating: 0x2A, count: 2048)
        try validPayload.write(to: validURL)

        let readData = try await LibraryUploadLimit.readBoundedFileOffMain(
            at: validURL,
            securityScoped: false,
            deleteTempFileOnFinish: true,
            maxBytes: AvatarCropMath.maxSourceBytes
        )
        #expect(readData == validPayload)
        #expect(fm.fileExists(atPath: validURL.path) == false)

        // Sparse 25 MiB + 1 byte file triggers pre-read fileSizeKey check without allocating 25+ MiB in RAM,
        // and defer deletes the temp file.
        let oversizedURL = fm.temporaryDirectory.appendingPathComponent("picked-w56-oversized-\(UUID().uuidString).jpg")
        fm.createFile(atPath: oversizedURL.path, contents: nil)
        do {
            let handle = try FileHandle(forWritingTo: oversizedURL)
            try handle.truncate(atOffset: UInt64(AvatarCropMath.maxSourceBytes + 1))
            try handle.close()
        }

        let expectedError = LibraryUploadLimit.ReadError.fileTooLarge(
            actualBytes: Int64(AvatarCropMath.maxSourceBytes + 1),
            maxBytes: AvatarCropMath.maxSourceBytes
        )
        await #expect(throws: expectedError) {
            _ = try await LibraryUploadLimit.readBoundedFileOffMain(
                at: oversizedURL,
                securityScoped: false,
                deleteTempFileOnFinish: true,
                maxBytes: AvatarCropMath.maxSourceBytes
            )
        }
        #expect(fm.fileExists(atPath: oversizedURL.path) == false)
        #expect(expectedError.errorDescription?.contains("25 MB") == true)
    }
}
