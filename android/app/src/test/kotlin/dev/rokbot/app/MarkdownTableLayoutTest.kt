package dev.rokbot.app

import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.graphics.GraphicsLayerScope
import androidx.compose.ui.layout.AlignmentLine
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.constrainWidth
import dev.rokbot.app.ui.chat.MarkdownTableGridGeometry
import dev.rokbot.app.ui.chat.MarkdownTableGridMeasurePolicy
import dev.rokbot.app.ui.chat.computeTableColumnWidths
import dev.rokbot.app.ui.chat.resolveTableMinTotalWidthPx
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownTableLayoutTest {

    @Test
    fun `columns take max intrinsic width across all rows to keep vertical rules aligned`() {
        val intrinsic = listOf(
            listOf(80, 140, 60),
            listOf(120, 110, 90),
            listOf(180, 150, 70),
            listOf(200, 130, 100),
            listOf(240, 120, 80)
        )

        val widths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsic,
            colCount = 3,
            minColWidthPx = 40,
            maxColWidthPx = 500,
            dividerPx = 10
        )

        assertArrayEquals(intArrayOf(240, 150, 100), widths)
    }

    @Test
    fun `method name column scenario computes shared width for every row`() {
        val intrinsic = listOf(
            listOf(120, 200),
            listOf(168, 180),
            listOf(250, 150),
            listOf(310, 260),
            listOf(290, 140)
        )

        val widths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsic,
            colCount = 2,
            minColWidthPx = 72,
            maxColWidthPx = 240,
            dividerPx = 2
        )

        assertArrayEquals(intArrayOf(240, 240), widths)
    }

    @Test
    fun `min and max column widths clamp natural widths`() {
        val intrinsic = listOf(
            listOf(10, 700, 150),
            listOf(30, 900, 120)
        )

        val widths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsic,
            colCount = 3,
            minColWidthPx = 72,
            maxColWidthPx = 240,
            dividerPx = 2
        )

        assertArrayEquals(intArrayOf(72, 240, 150), widths)
    }

    @Test
    fun `narrow table expands by width weight to exactly fill min total width`() {
        val intrinsic = listOf(listOf(100, 300))
        val divider = 10
        val minTotal = 610

        val widths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsic,
            colCount = 2,
            minColWidthPx = 50,
            maxColWidthPx = 500,
            dividerPx = divider,
            minTotalWidthPx = minTotal
        )

        assertArrayEquals(intArrayOf(150, 450), widths)
        assertEquals(minTotal, widths.sum() + divider * (2 - 1))
    }

    @Test
    fun `narrow table expansion puts integer remainder into last column`() {
        val widths = computeTableColumnWidths(
            intrinsicCellWidths = listOf(listOf(100, 200)),
            colCount = 2,
            minColWidthPx = 0,
            maxColWidthPx = 500,
            dividerPx = 0,
            minTotalWidthPx = 400
        )

        assertArrayEquals(intArrayOf(133, 267), widths)
        assertEquals(400, widths.sum())
    }

    @Test
    fun `zero width columns split extra space evenly with remainder in last column`() {
        val widths = computeTableColumnWidths(
            intrinsicCellWidths = listOf(listOf(0, 0, 0)),
            colCount = 3,
            minColWidthPx = 0,
            maxColWidthPx = 0,
            dividerPx = 0,
            minTotalWidthPx = 10
        )

        assertArrayEquals(intArrayOf(3, 3, 4), widths)
        assertEquals(10, widths.sum())
    }

    @Test
    fun `wide table keeps natural widths and does not compress to fit container`() {
        val intrinsic = listOf(listOf(200, 400, 300))

        val widths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsic,
            colCount = 3,
            minColWidthPx = 72,
            maxColWidthPx = 500,
            dividerPx = 2,
            minTotalWidthPx = 400
        )

        assertArrayEquals(intArrayOf(200, 400, 300), widths)
        assertTrue(widths.sum() + 2 * 2 > 400)
    }

    @Test
    fun `table exactly at min total width is unchanged`() {
        val widths = computeTableColumnWidths(
            intrinsicCellWidths = listOf(listOf(100, 200)),
            colCount = 2,
            minColWidthPx = 0,
            maxColWidthPx = 500,
            dividerPx = 5,
            minTotalWidthPx = 305
        )

        assertArrayEquals(intArrayOf(100, 200), widths)
    }

    @Test
    fun `rows missing trailing columns are treated as zero width`() {
        val intrinsic = listOf(
            listOf(100, 180, 60),
            listOf(120),
            emptyList()
        )

        val widths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsic,
            colCount = 3,
            minColWidthPx = 72,
            maxColWidthPx = 240,
            dividerPx = 2
        )

        assertArrayEquals(intArrayOf(120, 180, 72), widths)
    }

    @Test
    fun `single column table clamps and fills correctly`() {
        val natural = computeTableColumnWidths(
            intrinsicCellWidths = listOf(listOf(100), listOf(140)),
            colCount = 1,
            minColWidthPx = 72,
            maxColWidthPx = 240,
            dividerPx = 2
        )
        assertArrayEquals(intArrayOf(140), natural)

        val filled = computeTableColumnWidths(
            intrinsicCellWidths = listOf(listOf(140)),
            colCount = 1,
            minColWidthPx = 72,
            maxColWidthPx = 240,
            dividerPx = 2,
            minTotalWidthPx = 500
        )
        assertArrayEquals(intArrayOf(500), filled)
    }

    @Test
    fun `zero columns returns empty array`() {
        assertArrayEquals(
            IntArray(0),
            computeTableColumnWidths(
                intrinsicCellWidths = listOf(listOf(100)),
                colCount = 0,
                minColWidthPx = 72,
                maxColWidthPx = 240,
                dividerPx = 2
            )
        )
        assertArrayEquals(
            IntArray(0),
            computeTableColumnWidths(
                intrinsicCellWidths = emptyList(),
                colCount = -3,
                minColWidthPx = 72,
                maxColWidthPx = 240,
                dividerPx = 2
            )
        )
    }

    @Test
    fun `empty cell data still respects minimum column width`() {
        val widths = computeTableColumnWidths(
            intrinsicCellWidths = emptyList(),
            colCount = 2,
            minColWidthPx = 72,
            maxColWidthPx = 240,
            dividerPx = 2
        )

        assertArrayEquals(intArrayOf(72, 72), widths)
    }

    @Test
    fun `negative inputs are sanitized`() {
        val widths = computeTableColumnWidths(
            intrinsicCellWidths = listOf(listOf(-50, 100)),
            colCount = 2,
            minColWidthPx = -10,
            maxColWidthPx = -20,
            dividerPx = -5,
            minTotalWidthPx = -100
        )

        assertArrayEquals(intArrayOf(0, 0), widths)
    }

    @Test
    fun `max below min is raised to min before clamping`() {
        val widths = computeTableColumnWidths(
            intrinsicCellWidths = listOf(listOf(100, 200)),
            colCount = 2,
            minColWidthPx = 120,
            maxColWidthPx = 80,
            dividerPx = 2
        )

        assertArrayEquals(intArrayOf(120, 120), widths)
    }

    @Test
    fun `explicit min total width takes precedence over fallback width`() {
        assertEquals(500, resolveTableMinTotalWidthPx(500, 300))
        assertEquals(300, resolveTableMinTotalWidthPx(0, 300))
        assertEquals(0, resolveTableMinTotalWidthPx(0, Constraints.Infinity))
        assertEquals(0, resolveTableMinTotalWidthPx(0, 0))
        assertEquals(0, resolveTableMinTotalWidthPx(0, -10))
    }

    @Test
    fun `measure policy expands narrow table to constraints min width when min total is not set`() {
        val geometry = MarkdownTableGridGeometry()
        val policy = MarkdownTableGridMeasurePolicy(
            rowCount = 2,
            colCount = 2,
            minColWidthPx = 20,
            maxColWidthPx = 500,
            dividerPx = 4,
            minTotalWidthPx = 0,
            geometry = geometry
        )
        val cells = listOf(
            FakeTableMeasurable(30, height = 20),
            FakeTableMeasurable(40, height = 20),
            FakeTableMeasurable(50, height = 20),
            FakeTableMeasurable(60, height = 20)
        )
        val constraints = Constraints(
            minWidth = 600,
            maxWidth = 600,
            minHeight = 0,
            maxHeight = Constraints.Infinity
        )

        val result = with(policy) { FakeMeasureScope().measure(cells, constraints) }

        assertEquals(600, result.width)
        assertEquals(600, geometry.contentWidth)
        assertEquals(600, geometry.colWidths.sum() + 4)
        assertEquals(600, geometry.contentWidth)
        assertEquals(2, geometry.colOffsets.size)
        assertEquals(2, geometry.rowOffsets.size)
        assertEquals(20 + 4 + 20, geometry.contentHeight)
        assertTrue(geometry.version > 0)
    }

    @Test
    fun `measure policy keeps natural width for wide table exceeding min width`() {
        val geometry = MarkdownTableGridGeometry()
        val policy = MarkdownTableGridMeasurePolicy(
            rowCount = 1,
            colCount = 2,
            minColWidthPx = 20,
            maxColWidthPx = 500,
            dividerPx = 4,
            minTotalWidthPx = 0,
            geometry = geometry
        )
        val cells = listOf(
            FakeTableMeasurable(200, height = 20),
            FakeTableMeasurable(400, height = 20)
        )
        val constraints = Constraints(
            minWidth = 400,
            maxWidth = Constraints.Infinity,
            minHeight = 0,
            maxHeight = Constraints.Infinity
        )

        val result = with(policy) { FakeMeasureScope().measure(cells, constraints) }

        assertArrayEquals(intArrayOf(200, 400), geometry.colWidths)
        assertEquals(604, result.width)
        assertEquals(604, geometry.contentWidth)
        assertTrue(result.width > constraints.minWidth)
    }

    @Test
    fun `intrinsic height methods compute finite height without throwing`() {
        val geometry = MarkdownTableGridGeometry()
        val policy = MarkdownTableGridMeasurePolicy(
            rowCount = 2,
            colCount = 2,
            minColWidthPx = 20,
            maxColWidthPx = 500,
            dividerPx = 4,
            minTotalWidthPx = 0,
            geometry = geometry
        )
        val cells = List(4) {
            FakeTableMeasurable(100) { width -> if (width >= 250) 40 else 80 }
        }
        val scope = FakeIntrinsicMeasureScope()

        val minFinite = with(policy) { scope.minIntrinsicHeight(cells, 600) }
        val maxFinite = with(policy) { scope.maxIntrinsicHeight(cells, 600) }
        val minUnbounded = with(policy) { scope.minIntrinsicHeight(cells, Constraints.Infinity) }
        val maxUnbounded = with(policy) { scope.maxIntrinsicHeight(cells, Constraints.Infinity) }

        assertEquals(84, minFinite)
        assertEquals(84, maxFinite)
        assertEquals(164, minUnbounded)
        assertEquals(164, maxUnbounded)
        assertTrue(minFinite >= 0 && maxFinite >= 0)
    }

    @Test
    fun `geometry content height stays at table height under large parent min height`() {
        val geometry = MarkdownTableGridGeometry()
        val policy = MarkdownTableGridMeasurePolicy(
            rowCount = 2,
            colCount = 1,
            minColWidthPx = 20,
            maxColWidthPx = 500,
            dividerPx = 4,
            minTotalWidthPx = 0,
            geometry = geometry
        )
        val cells = listOf(
            FakeTableMeasurable(100, height = 30),
            FakeTableMeasurable(100, height = 30)
        )
        val stretchedConstraints = Constraints(
            minWidth = 300,
            maxWidth = 300,
            minHeight = 1000,
            maxHeight = 1000
        )

        val stretched = with(policy) { FakeMeasureScope().measure(cells, stretchedConstraints) }
        assertEquals(64, geometry.contentHeight)
        assertEquals(300, geometry.contentWidth)
        assertEquals(1000, stretched.height)

        val naturalConstraints = Constraints(
            minWidth = 300,
            maxWidth = 300,
            minHeight = 0,
            maxHeight = Constraints.Infinity
        )
        val natural = with(policy) { FakeMeasureScope().measure(cells, naturalConstraints) }
        assertEquals(64, geometry.contentHeight)
        assertEquals(64, natural.height)
    }

    @Test
    fun `measure policy never observes snapshot reads and version only increments on geometry change`() {
        val geometry = MarkdownTableGridGeometry()
        val policy = MarkdownTableGridMeasurePolicy(
            rowCount = 2,
            colCount = 2,
            minColWidthPx = 20,
            maxColWidthPx = 500,
            dividerPx = 4,
            minTotalWidthPx = 0,
            geometry = geometry
        )
        val firstCells = listOf(
            FakeTableMeasurable(30, height = 20),
            FakeTableMeasurable(40, height = 20),
            FakeTableMeasurable(50, height = 20),
            FakeTableMeasurable(60, height = 20)
        )
        val constraints = Constraints(
            minWidth = 600,
            maxWidth = 600,
            minHeight = 0,
            maxHeight = Constraints.Infinity
        )

        val firstReads = mutableListOf<Any>()
        Snapshot.observe(readObserver = { firstReads += it }) {
            with(policy) { FakeMeasureScope().measure(firstCells, constraints) }
        }
        assertTrue(
            "首次测量不应产生任何 Snapshot 读观测，实际：$firstReads",
            firstReads.isEmpty()
        )
        assertEquals(1, geometry.version)

        val repeatReads = mutableListOf<Any>()
        Snapshot.observe(readObserver = { repeatReads += it }) {
            with(policy) { FakeMeasureScope().measure(firstCells, constraints) }
        }
        assertTrue(
            "相同约束重复测量不应产生任何 Snapshot 读观测，实际：$repeatReads",
            repeatReads.isEmpty()
        )
        assertEquals("相同约束重复测量 version 不应变化", 1, geometry.version)

        val resizedCells = listOf(
            FakeTableMeasurable(90, height = 30),
            FakeTableMeasurable(120, height = 40),
            FakeTableMeasurable(60, height = 25),
            FakeTableMeasurable(150, height = 35)
        )
        val changedReads = mutableListOf<Any>()
        Snapshot.observe(readObserver = { changedReads += it }) {
            with(policy) { FakeMeasureScope().measure(resizedCells, constraints) }
        }
        assertTrue(
            "尺寸变化后测量不应产生任何 Snapshot 读观测，实际：$changedReads",
            changedReads.isEmpty()
        )
        assertEquals("几何变化后 version 应严格递增", 2, geometry.version)
    }

    @Test
    fun `empty measure branch does not observe snapshot reads and keeps version stable`() {
        val geometry = MarkdownTableGridGeometry()
        val policy = MarkdownTableGridMeasurePolicy(
            rowCount = 0,
            colCount = 0,
            minColWidthPx = 20,
            maxColWidthPx = 500,
            dividerPx = 4,
            minTotalWidthPx = 0,
            geometry = geometry
        )
        val constraints = Constraints(
            minWidth = 0,
            maxWidth = Constraints.Infinity,
            minHeight = 0,
            maxHeight = Constraints.Infinity
        )

        val firstReads = mutableListOf<Any>()
        Snapshot.observe(readObserver = { firstReads += it }) {
            with(policy) { FakeMeasureScope().measure(emptyList(), constraints) }
        }
        assertTrue(
            "空单元格分支首次测量不应产生任何 Snapshot 读观测，实际：$firstReads",
            firstReads.isEmpty()
        )
        assertEquals(1, geometry.version)

        val repeatReads = mutableListOf<Any>()
        Snapshot.observe(readObserver = { repeatReads += it }) {
            with(policy) { FakeMeasureScope().measure(emptyList(), constraints) }
        }
        assertTrue(
            "空单元格分支重复测量不应产生任何 Snapshot 读观测，实际：$repeatReads",
            repeatReads.isEmpty()
        )
        assertEquals(1, geometry.version)
    }
}

private class FakeTableMeasurable(
    private val intrinsicWidth: Int,
    private val heightForWidth: (Int) -> Int
) : Measurable {
    constructor(intrinsicWidth: Int, height: Int) : this(intrinsicWidth, { height })

    override val parentData: Any? = null

    override fun minIntrinsicWidth(height: Int): Int = intrinsicWidth

    override fun maxIntrinsicWidth(height: Int): Int = intrinsicWidth

    override fun minIntrinsicHeight(width: Int): Int = heightForWidth(width)

    override fun maxIntrinsicHeight(width: Int): Int = heightForWidth(width)

    override fun measure(constraints: Constraints): Placeable {
        val width = constraints.constrainWidth(intrinsicWidth)
        val basisWidth = if (constraints.hasBoundedWidth) constraints.maxWidth else intrinsicWidth
        val height = constraints.constrainHeight(heightForWidth(basisWidth))
        return FakePlaceable(width, height)
    }
}

private class FakePlaceable(width: Int, height: Int) : Placeable() {
    init {
        widthField.setInt(this, width)
        heightField.setInt(this, height)
    }

    override fun get(alignmentLine: AlignmentLine): Int = Int.MIN_VALUE

    override fun placeAt(
        position: IntOffset,
        zIndex: Float,
        layerBlock: (GraphicsLayerScope.() -> Unit)?
    ) = Unit

    companion object {
        private val widthField = Placeable::class.java.getDeclaredField("width").apply {
            isAccessible = true
        }
        private val heightField = Placeable::class.java.getDeclaredField("height").apply {
            isAccessible = true
        }
    }
}

private class FakeMeasureScope : MeasureScope {
    override val density: Float = 1f
    override val fontScale: Float = 1f
    override val layoutDirection: LayoutDirection = LayoutDirection.Ltr

    override fun layout(
        width: Int,
        height: Int,
        alignmentLines: Map<AlignmentLine, Int>,
        placementBlock: Placeable.PlacementScope.() -> Unit
    ): MeasureResult = object : MeasureResult {
        override val width: Int = width
        override val height: Int = height
        override val alignmentLines: Map<AlignmentLine, Int> = alignmentLines
        override fun placeChildren() = Unit
    }
}

private class FakeIntrinsicMeasureScope : IntrinsicMeasureScope {
    override val density: Float = 1f
    override val fontScale: Float = 1f
    override val layoutDirection: LayoutDirection = LayoutDirection.Ltr
}
