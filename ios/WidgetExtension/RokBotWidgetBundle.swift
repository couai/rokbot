import SwiftUI
import WidgetKit

@main
struct RokBotWidgetBundle: WidgetBundle {
    var body: some Widget {
        RokBotSmartWidget()
        #if canImport(ActivityKit)
        RokBotLiveActivityWidget()
        #endif
    }
}
