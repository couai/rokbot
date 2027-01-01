package dev.rokbot.app

import android.content.Context
import android.net.Uri
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.ComposeNavigator
import androidx.navigation.compose.composable
import androidx.navigation.createGraph
import androidx.navigation.navArgument
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave59AndroidHardeningTest {

    private lateinit var context: Context
    private val testMainDispatcher = UnconfinedTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testMainDispatcher)
        context = ApplicationProvider.getApplicationContext()
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun createTestNavController(): NavHostController {
        val navController = NavHostController(context)
        navController.navigatorProvider.addNavigator(ComposeNavigator())
        navController.graph = navController.createGraph(startDestination = "home") {
            composable("home") {}
            composable(
                route = "pairing?host={host}&username={username}&password={password}",
                arguments = listOf(
                    navArgument("host") { type = NavType.StringType; defaultValue = "" },
                    navArgument("username") { type = NavType.StringType; defaultValue = "" },
                    navArgument("password") { type = NavType.StringType; defaultValue = "" }
                )
            ) {}
            composable(
                route = "workbench?tabId={tabId}&machineId={machineId}&conversationId={conversationId}&prompt={prompt}",
                arguments = listOf(
                    navArgument("tabId") { type = NavType.StringType; defaultValue = "" },
                    navArgument("machineId") { type = NavType.StringType; defaultValue = "" },
                    navArgument("conversationId") { type = NavType.StringType; defaultValue = "" },
                    navArgument("prompt") { type = NavType.StringType; defaultValue = "" }
                )
            ) {}
            composable(
                route = "chat/{agentId}?jumpEntryId={jumpEntryId}&jumpToken={jumpToken}&openSearch={openSearch}",
                arguments = listOf(
                    navArgument("agentId") { type = NavType.StringType },
                    navArgument("jumpEntryId") { type = NavType.StringType; defaultValue = "" },
                    navArgument("jumpToken") { type = NavType.StringType; defaultValue = "" },
                    navArgument("openSearch") { type = NavType.BoolType; defaultValue = false }
                )
            ) {}
            composable(
                route = "agent-exchange/{agentId}/{peerAgentId}?peerName={peerName}",
                arguments = listOf(
                    navArgument("agentId") { type = NavType.StringType },
                    navArgument("peerAgentId") { type = NavType.StringType },
                    navArgument("peerName") { type = NavType.StringType; defaultValue = "" }
                )
            ) {}
            composable(
                route = "detail/{agentId}",
                arguments = listOf(navArgument("agentId") { type = NavType.StringType })
            ) {}
            composable(
                route = "library/{agentId}?agentName={agentName}",
                arguments = listOf(
                    navArgument("agentId") { type = NavType.StringType },
                    navArgument("agentName") { type = NavType.StringType; defaultValue = "" }
                )
            ) {}
            composable(
                route = "skill-detail/{agentId}/{skillId}",
                arguments = listOf(
                    navArgument("agentId") { type = NavType.StringType },
                    navArgument("skillId") { type = NavType.StringType }
                )
            ) {}
            composable(
                route = "settings?anchor={anchor}",
                arguments = listOf(navArgument("anchor") { type = NavType.StringType; defaultValue = "" })
            ) {}
            composable(
                route = "connectors?agentId={agentId}",
                arguments = listOf(navArgument("agentId") { type = NavType.StringType; defaultValue = "" })
            ) {}
            composable(
                route = "avatar-style?agentId={agentId}",
                arguments = listOf(navArgument("agentId") { type = NavType.StringType; defaultValue = "" })
            ) {}
            composable(
                route = "vault?agentId={agentId}",
                arguments = listOf(navArgument("agentId") { type = NavType.StringType; defaultValue = "" })
            ) {}
            composable(
                route = "usage?agentId={agentId}",
                arguments = listOf(navArgument("agentId") { type = NavType.StringType; defaultValue = "" })
            ) {}
            composable(
                route = "canvas/{canvasId}",
                arguments = listOf(navArgument("canvasId") { type = NavType.StringType })
            ) {}
            composable(
                route = "automations/{agentId}",
                arguments = listOf(navArgument("agentId") { type = NavType.StringType })
            ) {}
        }
        return navController
    }

    @Test
    fun `pairing route round-trips percent-encoded special characters without double-decoding`() {
        val navController = createTestNavController()
        val rawHost = "https://gateway.example.com:8443/api?tag=a+b%20c@d%25e"
        val rawUser = "alice+ops@example.com %20 %25"
        val rawPass = "p@ss%20word+100%25!#&="

        navController.navigate(
            buildPairingNavRoute(
                host = rawHost,
                username = rawUser,
                password = rawPass
            )
        )

        val entry = navController.currentBackStackEntry
        assertEquals(rawHost, entry.navOptionalStringArg("host"))
        assertEquals(rawUser, entry.navOptionalStringArg("username"))
        assertEquals(rawPass, entry.navOptionalStringArg("password"))
    }

    @Test
    fun `pairing route treats empty query params as null via navOptionalStringArg`() {
        val navController = createTestNavController()

        navController.navigate(buildPairingNavRoute())

        val entry = navController.currentBackStackEntry
        assertNull(entry.navOptionalStringArg("host"))
        assertNull(entry.navOptionalStringArg("username"))
        assertNull(entry.navOptionalStringArg("password"))
    }

    @Test
    fun `workbench route round-trips prompt and identifiers containing percent20 percent25 plus and at losslessly`() {
        val navController = createTestNavController()
        val rawTabId = "tab+main@1%20%25"
        val rawMachineId = "mac-studio+01@tailnet%2520"
        val rawConvId = "conv/2026+a@b%20c%25d"
        val rawPrompt = "Explain 100% vs 50%25 + check %20 spacing & email user@host.dev"

        navController.navigate(
            buildWorkbenchNavRoute(
                tabId = rawTabId,
                machineId = rawMachineId,
                conversationId = rawConvId,
                prompt = rawPrompt
            )
        )

        val entry = navController.currentBackStackEntry
        assertEquals(rawTabId, entry.navOptionalStringArg("tabId"))
        assertEquals(rawMachineId, entry.navOptionalStringArg("machineId"))
        assertEquals(rawConvId, entry.navOptionalStringArg("conversationId"))
        assertEquals(rawPrompt, entry.navOptionalStringArg("prompt"))
    }

    @Test
    fun `chat route round-trips agentId jumpEntryId and jumpToken with percent20 percent25 plus and at`() {
        val navController = createTestNavController()
        val rawAgentId = "bot+alpha@prod%20%25"
        val rawJumpEntryId = "entry+42@msg%20%25id"
        val rawJumpToken = "tok+1@%20%25"

        navController.navigate(
            buildChatNavRoute(
                agentId = rawAgentId,
                jumpEntryId = rawJumpEntryId,
                jumpToken = rawJumpToken,
                openSearch = true
            )
        )

        val entry = navController.currentBackStackEntry
        assertEquals(rawAgentId, entry.navStringArg("agentId"))
        assertEquals(rawJumpEntryId, entry.navOptionalStringArg("jumpEntryId"))
        assertEquals(rawJumpToken, entry.navOptionalStringArg("jumpToken"))
        assertEquals(true, entry?.arguments?.getBoolean("openSearch"))
    }

    @Test
    fun `path and query arguments on exchange library skill-detail and previousBackStackEntry round-trip losslessly`() {
        val navController = createTestNavController()
        val selfId = "bot+self@1%25"
        val peerId = "bot+peer@2%20"
        val peerName = "Peer 100%25 + A@B"

        navController.navigate(
            "agent-exchange/${Uri.encode(selfId)}/${Uri.encode(peerId)}?peerName=${Uri.encode(peerName)}"
        )
        val exchangeEntry = navController.currentBackStackEntry
        assertEquals(selfId, exchangeEntry.navStringArg("agentId"))
        assertEquals(peerId, exchangeEntry.navStringArg("peerAgentId"))
        assertEquals(peerName, exchangeEntry.navStringArg("peerName"))

        // Push a detail route on top and verify previousEntry reads (used by UnderlyingRoutePreview) stay lossless.
        val detailAgent = "agent+detail@%20%25"
        navController.navigate("detail/${Uri.encode(detailAgent)}")
        val currentDetail = navController.currentBackStackEntry
        val previousExchange = navController.previousBackStackEntry
        assertEquals(detailAgent, currentDetail.navStringArg("agentId"))
        assertEquals(selfId, previousExchange.navStringArg("agentId"))
        assertEquals(peerId, previousExchange.navStringArg("peerAgentId"))
        assertEquals(peerName, previousExchange.navStringArg("peerName"))

        val skillId = "skill+foo@%20%25"
        navController.navigate("skill-detail/${Uri.encode(detailAgent)}/${Uri.encode(skillId)}")
        val skillEntry = navController.currentBackStackEntry
        assertEquals(detailAgent, skillEntry.navStringArg("agentId"))
        assertEquals(skillId, skillEntry.navStringArg("skillId"))

        val libName = "Library 50%25 + %20 @lab"
        navController.navigate("library/${Uri.encode(detailAgent)}?agentName=${Uri.encode(libName)}")
        val libraryEntry = navController.currentBackStackEntry
        assertEquals(detailAgent, libraryEntry.navStringArg("agentId"))
        assertEquals(libName, libraryEntry.navStringArg("agentName"))

        val anchor = "section+1@%20%25"
        navController.navigate("settings?anchor=${Uri.encode(anchor)}")
        val settingsEntry = navController.currentBackStackEntry
        assertEquals(anchor, settingsEntry.navOptionalStringArg("anchor"))

        val specialId = "id+1@%20%25"
        navController.navigate("connectors?agentId=${Uri.encode(specialId)}")
        assertEquals(specialId, navController.currentBackStackEntry.navOptionalStringArg("agentId"))

        navController.navigate("avatar-style?agentId=${Uri.encode(specialId)}")
        assertEquals(specialId, navController.currentBackStackEntry.navOptionalStringArg("agentId"))

        navController.navigate("vault?agentId=${Uri.encode(specialId)}")
        assertEquals(specialId, navController.currentBackStackEntry.navOptionalStringArg("agentId"))

        navController.navigate("usage?agentId=${Uri.encode(specialId)}")
        assertEquals(specialId, navController.currentBackStackEntry.navOptionalStringArg("agentId"))

        navController.navigate("canvas/${Uri.encode(specialId)}")
        assertEquals(specialId, navController.currentBackStackEntry.navStringArg("canvasId"))

        navController.navigate("automations/${Uri.encode(specialId)}")
        assertEquals(specialId, navController.currentBackStackEntry.navStringArg("agentId"))

        val nullEntry: NavBackStackEntry? = null
        assertEquals("", nullEntry.navStringArg("agentId"))
        assertNull(nullEntry.navOptionalStringArg("agentId"))
        assertTrue(buildPairingNavRoute().startsWith("pairing?"))
    }
}
