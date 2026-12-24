import XCTest
@testable import RokBotCore

final class RokBotConnectQRParserTests: XCTestCase {
    func testParsesRokbotConnectUriWithTailcatAndUsername() {
        let raw = "rokbot://connect?url=https%3A%2F%2Fprokbot.cosfoc.com&username=alice&tailcat=tailcat%3A%2F%2Fconnect%2FtcNode123456789012345678901234567890"
        let parsed = RokBotConnectQRParser.parse(raw)
        XCTAssertNotNil(parsed)
        XCTAssertEqual(parsed?.url, "https://prokbot.cosfoc.com")
        XCTAssertEqual(parsed?.username, "alice")
        XCTAssertEqual(parsed?.tailcat, "tailcat://connect/tcNode123456789012345678901234567890")
    }

    func testParsesRokbotLocalConnectUri() {
        let raw = "rokbot-local://connect?url=http%3A%2F%2F192.168.1.20%3A8000&username=admin"
        let parsed = RokBotConnectQRParser.parse(raw)
        XCTAssertNotNil(parsed)
        XCTAssertEqual(parsed?.url, "http://192.168.1.20:8000")
        XCTAssertEqual(parsed?.username, "admin")
    }

    func testParsesRawTailcatLink() {
        let tc = "tailcat://connect/tcRawNode123456789012345678901234567890"
        let parsed = RokBotConnectQRParser.parse(tc)
        XCTAssertNotNil(parsed)
        XCTAssertNil(parsed?.url)
        XCTAssertEqual(parsed?.tailcat, tc)
    }

    func testNormalizesRawHttpAdminAndWebUrlsToOrigin() {
        XCTAssertEqual(
            RokBotConnectQRParser.parse("https://prokbot.cosfoc.com/admin/#/overview")?.url,
            "https://prokbot.cosfoc.com"
        )
        XCTAssertEqual(
            RokBotConnectQRParser.parse("http://192.168.1.10:8000/web/login?foo=bar")?.url,
            "http://192.168.1.10:8000"
        )
    }

    func testParsesJsonConnectPayloadAndRejectsInvalidStrings() {
        let json = #"{"hostUrl":"https://demo.rokbot.dev/admin","user":"bob","password":"secret","auto":true}"#
        let parsed = RokBotConnectQRParser.parse(json)
        XCTAssertNotNil(parsed)
        XCTAssertEqual(parsed?.url, "https://demo.rokbot.dev")
        XCTAssertEqual(parsed?.username, "bob")
        XCTAssertEqual(parsed?.password, "secret")
        XCTAssertEqual(parsed?.auto, true)

        XCTAssertNil(RokBotConnectQRParser.parse(""))
        XCTAssertNil(RokBotConnectQRParser.parse("hello world"))
        XCTAssertNil(RokBotConnectQRParser.parse("{}"))
    }
}
