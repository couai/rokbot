import Foundation
import Testing
@testable import RokBotCore

@Suite("Phase D v0.1.14 Cleanroom Parity Contracts")
struct PhaseDParityTests {

    @Test("Focal-point centroid zoom math keeps focal point stationary, rubber-bands smoothly, and detects 1.0x detent snap")
    func focalPointCropMathAndRubberBand() {
        // Zooming 1.0x -> 2.0x around focal point (+60, -40) with zero initial offset:
        // offset1 = focal - (focal - 0) * (2.0 / 1.0) = -focal = (-60, +40)
        let pose = AvatarCropMath.focalZoomPose(
            imageWidth: 1200,
            imageHeight: 1200,
            currentZoom: 1.0,
            currentOffsetX: 0,
            currentOffsetY: 0,
            targetZoom: 2.0,
            focalX: 60,
            focalY: -40,
            viewportSize: 272,
            allowRubberBand: false
        )
        #expect(abs(pose.zoom - 2.0) < 0.001)
        #expect(abs(pose.offsetX - (-60.0)) < 0.001)
        #expect(abs(pose.offsetY - 40.0) < 0.001)

        // Rubber-band allows controlled overscroll beyond limits during active gesture, then clamps cleanly on release
        let rubber = AvatarCropMath.rubberBandPose(
            imageWidth: 1000,
            imageHeight: 1000,
            zoom: 0.5,
            offsetX: 300,
            offsetY: -300,
            viewportSize: 272
        )
        #expect(rubber.zoom < AvatarCropMath.minZoom)
        #expect(rubber.zoom >= AvatarCropMath.minZoom * 0.78)
        #expect(rubber.offsetX > 0)
        #expect(rubber.offsetX < 300)

        let clamped = AvatarCropMath.clampPose(
            imageWidth: 1000,
            imageHeight: 1000,
            zoom: rubber.zoom,
            offsetX: rubber.offsetX,
            offsetY: rubber.offsetY,
            viewportSize: 272
        )
        #expect(clamped.zoom == AvatarCropMath.minZoom)
        #expect(clamped.offsetX == 0)
        #expect(clamped.offsetY == 0)

        // Double-tap 1x <-> 2x toggle & % zoom readout & 1.0x snap detent
        #expect(AvatarCropMath.nextDoubleTapZoom(currentZoom: 1.0) == 2.0)
        #expect(AvatarCropMath.nextDoubleTapZoom(currentZoom: 1.49) == 2.0)
        #expect(AvatarCropMath.nextDoubleTapZoom(currentZoom: 1.5) == 1.0)
        #expect(AvatarCropMath.nextDoubleTapZoom(currentZoom: 2.0) == 1.0)

        #expect(AvatarCropMath.didSnapToBaseZoom(previousZoom: 1.4, newZoom: 1.0))
        #expect(!AvatarCropMath.didSnapToBaseZoom(previousZoom: 1.0, newZoom: 1.0))
        #expect(!AvatarCropMath.didSnapToBaseZoom(previousZoom: 2.0, newZoom: 1.5))

        #expect(AvatarCropMath.zoomPercentageText(1.0) == "100%")
        #expect(AvatarCropMath.zoomPercentageText(2.0) == "200%")
        #expect(AvatarCropMath.zoomPercentageText(1.354) == "135%")
    }

    @Test("RoutineToggleQueue serializes rapid double-taps in strict FIFO order without overlapping writes")
    @MainActor
    func serializedRoutineToggleQueue() async {
        let queue = RoutineToggleQueue()
        var events: [String] = []
        var activeCount = 0
        var maxConcurrent = 0

        let t1 = queue.enqueue(id: "routine-1") {
            activeCount += 1
            maxConcurrent = max(maxConcurrent, activeCount)
            events.append("start:1:true")
            try? await Task.sleep(for: .milliseconds(35))
            events.append("end:1:true")
            activeCount -= 1
        }
        let t2 = queue.enqueue(id: "routine-1") {
            activeCount += 1
            maxConcurrent = max(maxConcurrent, activeCount)
            events.append("start:2:false")
            try? await Task.sleep(for: .milliseconds(10))
            events.append("end:2:false")
            activeCount -= 1
        }
        let t3 = queue.enqueue(id: "routine-1") {
            activeCount += 1
            maxConcurrent = max(maxConcurrent, activeCount)
            events.append("start:3:true")
            events.append("end:3:true")
            activeCount -= 1
        }

        #expect(queue.isInFlight("routine-1"))
        await t1.value
        await t2.value
        await t3.value

        #expect(!queue.isInFlight("routine-1"))
        #expect(maxConcurrent == 1)
        #expect(events == [
            "start:1:true", "end:1:true",
            "start:2:false", "end:2:false",
            "start:3:true", "end:3:true",
        ])
    }

    @Test("OAuth callback URL parser handles rokbot:// code+state, status, cancellation, errors, and manual fallback")
    func oauthCallbackParsingAndManualFallback() {
        let successURL = URL(string: "rokbot://oauth/callback?code=auth_code_123&state=st_abc")!
        let parsedSuccess = RokBotOAuthCallbackParser.parse(successURL)
        #expect(parsedSuccess.isSuccess)
        #expect(!parsedSuccess.isCancelled)
        #expect(parsedSuccess.code == "auth_code_123")
        #expect(parsedSuccess.state == "st_abc")
        #expect(parsedSuccess.error == nil)

        let statusSuccessURL = URL(string: "rokbot://connectors/result?status=success")!
        let parsedStatusSuccess = RokBotOAuthCallbackParser.parse(statusSuccessURL)
        #expect(parsedStatusSuccess.isSuccess)
        #expect(parsedStatusSuccess.status == "success")

        let cancelledURL = URL(string: "rokbot://oauth/callback?error=access_denied&error_description=User%20cancelled")!
        let parsedCancel = RokBotOAuthCallbackParser.parse(cancelledURL)
        #expect(!parsedCancel.isSuccess)
        #expect(parsedCancel.isCancelled)
        #expect(parsedCancel.error == "access_denied")
        #expect(parsedCancel.errorDescription == "User cancelled")

        let errorURL = URL(string: "rokbot://connectors/result?status=error")!
        let parsedError = RokBotOAuthCallbackParser.parse(errorURL)
        #expect(!parsedError.isSuccess)
        #expect(!parsedError.isCancelled)
        #expect(parsedError.status == "error")

        let manualResp = ConnectorOAuthStartResponse(json: .object([
            "requiresManualConfig": .bool(true),
            "message": .string("Client ID not configured"),
        ]))
        #expect(manualResp.requiresManualConfig)
        #expect(manualResp.authorizationUrl == nil)

        let oauthResp = ConnectorOAuthStartResponse(json: .object([
            "authorizationUrl": .string("https://accounts.google.com/o/oauth2/v2/auth?state=s1"),
            "stateId": .string("s1"),
        ]))
        #expect(!oauthResp.requiresManualConfig)
        #expect(oauthResp.stateId == "s1")
    }

    @Test("LibraryFileRouter routes images/video to MediaLightbox and audio/PDF/docs to FilePreview / QLPreview")
    func libraryPreviewTypeRouting() {
        #expect(LibraryFileRouter.previewKind(fileName: "photo.PNG") == .image)
        #expect(LibraryFileRouter.previewKind(fileName: "avatar.heic") == .image)
        #expect(LibraryFileRouter.previewKind(fileName: "blob", contentType: "image/webp") == .image)

        #expect(LibraryFileRouter.previewKind(fileName: "demo.mp4") == .video)
        #expect(LibraryFileRouter.previewKind(fileName: "clip.MOV") == .video)
        #expect(LibraryFileRouter.previewKind(fileName: "stream", contentType: "video/quicktime") == .video)

        #expect(LibraryFileRouter.previewKind(fileName: "voice.m4a") == .audio)
        #expect(LibraryFileRouter.previewKind(fileName: "ping.wav") == .audio)
        #expect(LibraryFileRouter.previewKind(fileName: "track", contentType: "audio/mpeg") == .audio)

        #expect(LibraryFileRouter.previewKind(fileName: "spec.pdf") == .document)
        #expect(LibraryFileRouter.previewKind(fileName: "notes.md") == .document)
        #expect(LibraryFileRouter.previewKind(fileName: "report.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document") == .document)
        #expect(LibraryFileRouter.previewKind(fileName: "archive.bin") == .document)

        #expect(LibraryFileRouter.mimeType(for: "report.pdf") == "application/pdf")
        #expect(LibraryFileRouter.mimeType(for: "shot.jpg") == "image/jpeg")
    }

    @Test("Bot Memory and Routine Run History endpoints parse and degrade gracefully")
    func botMemoryAndRoutineRunsHTTP() async throws {
        let transport = MockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/local/agents/bot-1/memory" && req.httpMethod == "GET" {
                return (200, [:], Data(#"{"content":"Prefers concise answers","items":[{"id":"m1","kind":"preference","content":"Use TypeScript"}]}"#.utf8))
            }
            if path == "/local/agents/bot-1/memory" && req.httpMethod == "PUT" {
                return (200, [:], Data(#"{"content":"Updated memory"}"#.utf8))
            }
            if path == "/local/agents/bot-missing/memory" || path == "/local/memory/bot-missing" {
                return (404, [:], Data(#"{"error":"not found"}"#.utf8))
            }
            if path == "/api/getAgentAutomationRuns" {
                return (200, [:], Data(#"{"runs":[{"id":"r1","status":"succeeded","durationMs":420,"output":"Digest sent"},{"id":"r2","status":"failed","durationMs":1500,"error":"Timeout"}]}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "a", count: 32),
            transport: transport
        )

        let doc = try await client.getBotMemory(agentId: "bot-1")
        #expect(doc.content == "Prefers concise answers")
        #expect(doc.items.count == 1)
        #expect(doc.items.first?.kind == "preference")

        let saved = try await client.putBotMemory(agentId: "bot-1", content: "Updated memory")
        #expect(saved.content == "Updated memory")

        let emptyDoc = try await client.getBotMemory(agentId: "bot-missing")
        #expect(emptyDoc.content.isEmpty)
        #expect(emptyDoc.items.isEmpty)

        let runs = try await client.getAutomationRuns(id: "bot-1", automationId: "auto-1", limit: 10)
        #expect(runs.count == 2)
        #expect(runs[0].isSuccess)
        #expect(runs[0].formattedDuration == "420 ms")
        #expect(runs[1].isFailure)
        #expect(runs[1].formattedDuration == "1.5s")
        #expect(runs[1].error == "Timeout")
    }
}
