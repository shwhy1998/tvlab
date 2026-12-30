package com.tvlab.tv;

import org.json.JSONObject;
import org.junit.Test;
import java.util.List;
import java.util.Map;
import static org.junit.Assert.*;

public class TvLabFusionTest {
    @Test
    public void parsesDiscoveryPayloadAndRejectsForeignServices() {
        TvDiscovery.ServerCandidate ok = TvDiscovery.parseResponse(
            "{\"service\":\"tvlab\",\"name\":\"TVLab\",\"version\":\"1.0.0\",\"port\":18787,\"baseUrl\":\"http://192.168.18.3:18787/\"}"
        );
        assertNotNull(ok);
        assertEquals("TVLab", ok.name);
        assertEquals("1.0.0", ok.version);
        assertEquals("http://192.168.18.3:18787", ok.baseUrl);
        assertEquals(18787, ok.port);

        assertNull(TvDiscovery.parseResponse("{\"service\":\"other\",\"baseUrl\":\"http://1.2.3.4:80\"}"));
        assertNull(TvDiscovery.parseResponse("not-json"));
    }

    @Test
    public void parsesBootstrapAndEpgJsonAndMatchesByServerId() throws Exception {
        String bootstrapJson = "{"
            + "\"origin\":\"http://192.168.18.3:18787\","
            + "\"revision\":\"rev-42\","
            + "\"epgJsonUrl\":\"http://192.168.18.3:18787/tv/epg.json\","
            + "\"eventsUrl\":\"http://192.168.18.3:18787/tv/events\","
            + "\"heartbeatUrl\":\"http://192.168.18.3:18787/tv/heartbeat\","
            + "\"policy\":{\"aspectRatio\":\"16:9\",\"audioDecoder\":\"ffmpeg\",\"channelSwitchOrder\":\"reverse\",\"autoSwitchLine\":\"off\",\"showClock\":\"on\",\"showLogo\":\"off\",\"showEpgProgress\":\"on\",\"autoStartOnBoot\":\"on\",\"osdTimeoutSec\":8},"
            + "\"apk\":{\"version\":\"1.2.0\",\"size\":12345,\"sha256\":\"abc\",\"url\":\"http://192.168.18.3:18787/tv/app.apk\"},"
            + "\"channels\":[{"
            + "  \"id\":\"ch-cctv1\","
            + "  \"name\":\"CCTV-1\","
            + "  \"group\":\"央视频道\","
            + "  \"logoUrl\":\"http://192.168.18.3:18787/logos/ch-cctv1\","
            + "  \"epgId\":\"epg:CCTV-1\","
            + "  \"lines\":[{\"label\":\"高清\",\"protocol\":\"rtp\",\"url\":\"http://192.168.18.1:33988/rtp/233.18.204.52:5140?fcc=1.2.3.4:7777\"}]"
            + "}]"
            + "}";

        TvLabClient.BootstrapResult boot = TvLabClient.parseBootstrap(bootstrapJson, "http://192.168.18.3:18787");
        assertEquals("rev-42", boot.revision);
        assertEquals(1, boot.playlist.channels.size());
        Playlist.Channel ch = boot.playlist.channels.get(0);
        assertEquals("ch-cctv1", ch.serverId);
        assertEquals("CCTV-1", ch.name);
        assertEquals("高清", ch.lines.get(0).label);
        assertEquals("1.2.0", boot.apk.version);
        assertEquals("16:9", boot.policy.aspectRatio);
        assertTrue(boot.policy.isReverseChannelOrder());
        assertFalse(boot.policy.effectiveAutoSwitchLine());
        assertFalse(boot.policy.effectiveShowLogo());
        assertEquals(8000L, boot.policy.effectiveOsdTimeoutMs());

        String epgJson = "{\"programmes\":{\"ch-cctv1\":["
            + "{\"start\":\"20261223190000 +0800\",\"stop\":\"20261223193000 +0800\",\"title\":\"新闻联播\"}"
            + "]}}";
        Map<String, List<Playlist.Programme>> epg = TvLabClient.parseEpgJson(epgJson);
        boot.playlist.guide.putAll(epg);
        List<Playlist.Programme> list = boot.playlist.guide.get("ch-cctv1");
        assertNotNull(list);
        assertEquals(1, list.size());
        assertEquals("新闻联播", list.get(0).title);
        long mid = (list.get(0).start + list.get(0).end) / 2;
        assertEquals("新闻联播", boot.playlist.programmeAt(ch, false, mid).title);
    }

    @Test
    public void sameUrlBindsFreshBackupWithoutRetune() {
        Playlist.Channel old = new Playlist.Channel();
        old.lines.add(new Playlist.Line("primary", ""));
        old.lines.add(new Playlist.Line("removed", ""));
        PlayerController.PlaybackTarget target = new PlayerController.PlaybackTarget();
        target.channel = old;
        target.line = old.lines.get(0);
        Playlist.Channel fresh = new Playlist.Channel();
        fresh.lines.add(new Playlist.Line("primary", ""));
        fresh.lines.add(new Playlist.Line("new", ""));
        assertFalse(target.rebind(fresh, fresh.lines.get(1)));
        assertTrue(target.rebind(fresh, fresh.lines.get(0)));
        assertSame(fresh, target.channel);
        assertSame(fresh.lines.get(0), target.line);
        assertTrue(target.switchToBackup());
        assertSame(fresh.lines.get(1), target.line);
        assertFalse(target.switchToBackup());
    }

    @Test
    public void heartbeatRetriesUntilRevisionActuallyApplied() {
        ServerSync sync = new ServerSync();
        int first = sync.begin(true);
        sync.applied(first, "A");
        sync.finish(first);
        assertTrue(sync.needsChannels("B"));
        int failed = sync.begin(true);
        assertFalse(sync.needsChannels("B"));
        sync.finish(failed);
        assertTrue(sync.needsChannels("B"));
        int retry = sync.begin(true);
        sync.applied(retry, "B");
        sync.finish(retry);
        assertFalse(sync.needsChannels("B"));
    }

    @Test
    public void guideWaitsForChannelsAndStaleResponsesCannotOverwriteRevision() {
        ServerSync sync = new ServerSync();
        int stale = sync.begin(true);
        int latest = sync.begin(true);
        assertEquals(0, sync.begin(false));
        assertEquals(0, sync.begin(false));
        assertFalse(sync.current(stale));
        assertTrue(sync.current(latest));
        sync.applied(latest, "new");
        sync.applied(stale, "old");
        assertFalse(sync.finish(stale));
        assertTrue(sync.loading());
        assertTrue(sync.finish(latest));
        assertFalse(sync.needsChannels("new"));
        int guide = sync.begin(false);
        assertNotEquals(0, guide);
        assertFalse(sync.finish(guide));
        sync.reset();
        assertFalse(sync.current(guide));
        assertTrue(sync.needsChannels("new"));
    }

    @Test
    public void emptyCatalogueIsDistinctFromMalformedReply() throws Exception {
        String base = "http://localhost";
        TvLabClient.BootstrapResult empty = TvLabClient.parseBootstrap(
                "{\"revision\":\"empty\",\"channels\":[]}", base);
        assertTrue(empty.playlist.channels.isEmpty());
        assertEquals("empty", empty.revision);
        for (String bad : new String[]{"{}", "{\"channels\":[{}]}", "{\"channels\":null}"}) {
            assertThrows(java.io.IOException.class, () -> TvLabClient.parseBootstrap(bad, base));
        }
    }

    @Test
    public void comparesSemanticVersionsAndNormalizesServerUrls() {
        assertTrue(OtaUpdater.isNewerVersion("1.0.1", "1.0.0"));
        assertTrue(OtaUpdater.isNewerVersion("v1.2.0", "1.0.9"));
        assertFalse(OtaUpdater.isNewerVersion("1.0.0", "1.0.0"));
        assertFalse(OtaUpdater.isNewerVersion("0.9.9", "1.0.0"));

        assertEquals("http://192.168.18.3:8787", TvLabClient.normalizeServerBase("192.168.18.3:8787/playlist.m3u"));
        assertEquals("https://tv.home.arpa", TvLabClient.normalizeServerBase("https://tv.home.arpa/"));
        assertEquals("", TvLabClient.normalizeServerBase("ftp://1.2.3.4"));
    }

    @Test
    public void policyRoundTripJsonWorks() {
        TvPolicy p = TvPolicy.fromJson(null);
        assertEquals("auto", p.aspectRatio);
        assertEquals(4800L, p.effectiveOsdTimeoutMs());
        p.osdTimeoutSec = 10;
        p.showClock = "on";
        JSONObject j = p.toJson();
        TvPolicy p2 = TvPolicy.fromJson(j);
        assertEquals(10000L, p2.effectiveOsdTimeoutMs());
        assertEquals("on", p2.showClock);
    }

    @Test
    public void manifestDeclaresValidStandardAndLeanbackLaunchers() throws Exception {
        java.io.File manifest = new java.io.File("src/main/AndroidManifest.xml");
        assertTrue("AndroidManifest.xml should exist", manifest.isFile());
        String xml = new String(java.nio.file.Files.readAllBytes(manifest.toPath()), java.nio.charset.StandardCharsets.UTF_8);
        assertFalse("Manifest must not typo action as category.MAIN", xml.contains("android.intent.category.MAIN"));
        assertTrue("Manifest must declare standard LAUNCHER with action.MAIN",
            xml.replaceAll("\\s+", " ").contains(
                "<action android:name=\"android.intent.action.MAIN\"/> <category android:name=\"android.intent.category.LAUNCHER\"/>"
            ));
        assertTrue("Manifest must declare LEANBACK_LAUNCHER with action.MAIN",
            xml.replaceAll("\\s+", " ").contains(
                "<action android:name=\"android.intent.action.MAIN\"/> <category android:name=\"android.intent.category.LEANBACK_LAUNCHER\"/>"
            ));
    }

    @Test
    public void otaUpdaterIsCompatibleWithApi23() throws Exception {
        assertEquals(6201261L, OtaUpdater.parseContentLength("6201261", 100L));
        assertEquals(5000000000L, OtaUpdater.parseContentLength(" 5000000000 ", 100L));
        assertEquals(256L, OtaUpdater.parseContentLength(null, 256L));
        assertEquals(256L, OtaUpdater.parseContentLength("bad", 256L));
        assertEquals(256L, OtaUpdater.parseContentLength("-1", 256L));
        assertEquals(0L, OtaUpdater.parseContentLength(null, -5L));
        assertFalse(OtaUpdater.useContentUri(23));
        assertTrue(OtaUpdater.useContentUri(24));
        java.io.File src = new java.io.File("src/main/java/com/tvlab/tv/OtaUpdater.java");
        assertTrue("OtaUpdater.java should exist", src.isFile());
        String code = new String(java.nio.file.Files.readAllBytes(src.toPath()), java.nio.charset.StandardCharsets.UTF_8);
        assertFalse("OtaUpdater must not call API 24+ getContentLengthLong()", code.contains("getContentLengthLong"));

        java.io.File tmpRoot = java.nio.file.Files.createTempDirectory("tvlab-ota-dir-").toFile();
        try {
            java.io.File badExt = new java.io.File(tmpRoot, "unwritable-ext");
            assertTrue(badExt.createNewFile());
            java.io.File intCache = new java.io.File(tmpRoot, "internal-cache");
            java.io.File chosen = OtaUpdater.resolveWritableOtaDir(badExt, intCache, true);
            assertEquals(new java.io.File(intCache, "ota"), chosen);
            assertTrue("fallback internal ota dir should be created", chosen.isDirectory());

            java.io.File goodExt = new java.io.File(tmpRoot, "good-ext");
            java.io.File api24Chosen = OtaUpdater.resolveWritableOtaDir(goodExt, intCache, false);
            assertEquals(new java.io.File(intCache, "ota"), api24Chosen);
            assertFalse("API 24+ must not touch external cache dir", new java.io.File(goodExt, "ota").exists());
        } finally {
            for (java.io.File f : new java.io.File[]{
                new java.io.File(tmpRoot, "internal-cache/ota"),
                new java.io.File(tmpRoot, "internal-cache"),
                new java.io.File(tmpRoot, "unwritable-ext"),
                tmpRoot
            }) {
                f.delete();
            }
        }
    }

    @Test
    public void epgFetchFailureReportsPartialSyncToast() throws Exception {
        assertEquals("频道与 EPG 已同步", ServerSync.syncToast(false, false));
        assertEquals("频道已同步，节目单同步失败", ServerSync.syncToast(false, true));
        assertEquals("同步失败，请检查网络", ServerSync.syncToast(true, false));
        assertEquals("同步失败，请检查网络", ServerSync.syncToast(true, true));

        try (java.net.ServerSocket server = new java.net.ServerSocket(0, 4, java.net.InetAddress.getLoopbackAddress())) {
            int port = server.getLocalPort();
            String base = "http://127.0.0.1:" + port;
            byte[] bootBody = ("{"
                + "\"origin\":\"" + base + "\","
                + "\"revision\":\"rev-epg-err\","
                + "\"epgJsonUrl\":\"" + base + "/tv/epg.json\","
                + "\"channels\":[{\"id\":\"ch1\",\"name\":\"CCTV-1\",\"group\":\"央视\","
                + "\"lines\":[{\"label\":\"HD\",\"protocol\":\"http\",\"url\":\"" + base + "/stream\"}]}]"
                + "}").getBytes(java.nio.charset.StandardCharsets.UTF_8);
            byte[] epgBody = "{\"error\":\"epg failed\"}".getBytes(java.nio.charset.StandardCharsets.UTF_8);

            java.util.concurrent.FutureTask<Void> serve = new java.util.concurrent.FutureTask<>(() -> {
                for (int i = 0; i < 2; i++) {
                    try (java.net.Socket client = server.accept()) {
                        client.setSoTimeout(3000);
                        java.io.BufferedReader reader = new java.io.BufferedReader(
                            new java.io.InputStreamReader(client.getInputStream(), java.nio.charset.StandardCharsets.US_ASCII));
                        String requestLine = reader.readLine();
                        for (String line; (line = reader.readLine()) != null && !line.isEmpty();) {
                            // Consume headers.
                        }
                        boolean isEpg = requestLine != null && requestLine.contains("/tv/epg.json");
                        String status = isEpg ? "500 Internal Server Error" : "200 OK";
                        byte[] body = isEpg ? epgBody : bootBody;
                        java.io.OutputStream out = client.getOutputStream();
                        out.write(("HTTP/1.1 " + status + "\r\nContent-Type: application/json\r\nContent-Length: "
                            + body.length + "\r\nConnection: close\r\n\r\n").getBytes(java.nio.charset.StandardCharsets.US_ASCII));
                        out.write(body);
                    }
                }
                return null;
            });
            Thread worker = new Thread(serve, "epg-500-fixture");
            worker.setDaemon(true);
            worker.start();

            TvLabClient.BootstrapResult boot = TvLabClient.fetchBootstrap(base, "client-epg-test");
            assertEquals(1, boot.playlist.channels.size());
            java.io.IOException err = assertThrows(java.io.IOException.class,
                () -> TvLabClient.fetchEpgJson(boot.epgJsonUrl));
            assertTrue("Expected HTTP 500 error, got: " + err.getMessage(),
                err.getMessage() != null && err.getMessage().contains("500"));
            serve.get(5, java.util.concurrent.TimeUnit.SECONDS);
        }

        java.io.File mainSrc = new java.io.File("src/main/java/com/tvlab/tv/MainActivity.java");
        assertTrue("MainActivity.java should exist", mainSrc.isFile());
        String code = new String(java.nio.file.Files.readAllBytes(mainSrc.toPath()), java.nio.charset.StandardCharsets.UTF_8);
        assertTrue("MainActivity must mark epgFailed = true on EPG error", code.contains("epgFailed = true"));
        assertTrue("MainActivity must use ServerSync.syncToast", code.contains("ServerSync.syncToast"));
    }
}
