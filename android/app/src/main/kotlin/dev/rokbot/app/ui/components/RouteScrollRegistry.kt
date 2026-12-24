package dev.rokbot.app.ui.components

import androidx.compose.runtime.Stable
import dev.rokbot.app.ui.home.HomeScrollPositionHolder

/**
 * Shared scroll-position registry owned by [RokBotNavHost] so interactive back-swipe
 * previews (`UnderlyingRoutePreview`) render at the exact same scroll offset as the
 * live backstack destination — preventing vertical jump/bounce on pop transitions.
 */
@Stable
class RouteScrollRegistry {
    val home: HomeScrollPositionHolder = HomeScrollPositionHolder()
    private val scrollOffsets = HashMap<String, Int>()
    private val listPositions = HashMap<String, Pair<Int, Int>>()

    fun getOffset(key: String): Int = scrollOffsets[key] ?: 0

    fun setOffset(key: String, value: Int) {
        if (value <= 0) {
            scrollOffsets.remove(key)
        } else {
            scrollOffsets[key] = value
        }
    }

    fun getListPosition(key: String): Pair<Int, Int> = listPositions[key] ?: (0 to 0)

    fun setListPosition(key: String, index: Int, offset: Int) {
        if (index <= 0 && offset <= 0) {
            listPositions.remove(key)
        } else {
            listPositions[key] = index to offset
        }
    }

    fun clear() {
        home.index = 0
        home.offset = 0
        scrollOffsets.clear()
        listPositions.clear()
    }
}
