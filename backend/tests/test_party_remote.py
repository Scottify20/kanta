import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from app.main import app as main_app
from app.services.party.gateway import PartyGatewayManager, create_remote_app, rewrite_cover_url
from app.services.party.network import score_and_sort_interfaces
from app.services.party.permissions import PERMISSION_PRESETS
from app.services.party.state import compute_round_robin_order, party_hub
from app.services.separation.queue_manager import QueueItem, QueuePriority, queue_manager


def _reset_party_hub() -> None:
    party_hub.enabled = False
    party_hub.port = None
    party_hub.token = ""
    party_hub.token_generation = 0
    party_hub.revision = 0
    party_hub.permission_preset = "basic"
    party_hub.permissions = dict(PERMISSION_PRESETS["basic"])
    party_hub.user_permissions = {}
    party_hub.host_profile_id = None
    party_hub._host_pin_hash = ""
    party_hub._host_pin_salt = ""
    party_hub._host_unlocked_clients.clear()
    party_hub._pin_failures.clear()
    party_hub.queue_limit_per_guest = 0
    party_hub.selected_ip = None
    party_hub.roster = []
    party_hub.active_singer_id = None
    party_hub.duet_singer_id = None
    party_hub.queue_assignments = {}
    party_hub.round_robin_enabled = False
    party_hub.auto_adjust_key = True
    party_hub.now_playing = party_hub._empty_now_playing()
    party_hub._connected_clients.clear()
    party_hub._guest_subscribers.clear()
    party_hub._host_subscribers.clear()
    party_hub._prefs_loaded = True


class PartyNetworkDiscoveryTests(unittest.TestCase):
    def test_skips_loopback_link_local_and_deprioritizes_virtual_vpn(self):
        raw = [
            {"ip": "127.0.0.1", "name": "Loopback", "description": "Loopback"},
            {"ip": "169.254.12.5", "name": "APIPA", "description": "Ethernet"},
            {
                "ip": "172.25.160.1",
                "name": "vEthernet (WSL (Hyper-V firewall))",
                "description": "Hyper-V Virtual Ethernet Adapter",
                "has_gateway": False,
            },
            {
                "ip": "100.88.14.22",
                "name": "Tailscale",
                "description": "Tailscale Tunnel",
                "has_gateway": False,
            },
            {
                "ip": "192.168.1.42",
                "name": "Wi-Fi",
                "description": "Intel(R) Wi-Fi 6E AX211",
                "kind": "wifi",
                "has_gateway": True,
            },
            {
                "ip": "192.168.56.1",
                "name": "VirtualBox Host-Only Network",
                "description": "VirtualBox Host-Only Ethernet Adapter",
                "has_gateway": False,
            },
        ]
        result = score_and_sort_interfaces(raw, primary_route_ip="192.168.1.42")
        self.assertEqual(result["recommended_ip"], "192.168.1.42")
        ips = [i["ip"] for i in result["interfaces"]]
        self.assertNotIn("127.0.0.1", ips)
        self.assertNotIn("169.254.12.5", ips)
        self.assertTrue(result["interfaces"][0]["recommended"])
        self.assertFalse(result["interfaces"][0]["is_virtual"])
        virtual_by_ip = {i["ip"]: i["is_virtual"] for i in result["interfaces"]}
        self.assertTrue(virtual_by_ip["172.25.160.1"])
        self.assertTrue(virtual_by_ip["100.88.14.22"])
        self.assertTrue(virtual_by_ip["192.168.56.1"])

    def test_falls_back_to_primary_route_ip_when_enumeration_empty(self):
        result = score_and_sort_interfaces([], primary_route_ip="10.0.0.15")
        self.assertEqual(result["recommended_ip"], "10.0.0.15")
        self.assertEqual(len(result["interfaces"]), 1)
        self.assertTrue(result["interfaces"][0]["recommended"])


class RoundRobinOrderTests(unittest.TestCase):
    def test_interleaves_upcoming_tracks_after_current_singer(self):
        task_ids = ["t0", "t1", "t2", "t3", "t4"]
        assignments = {
            "t0": {"primarySingerId": "alice"},
            "t1": {"primarySingerId": "alice"},
            "t2": {"primarySingerId": "alice"},
            "t3": {"primarySingerId": "bob"},
            "t4": {"primarySingerId": "carol"},
        }
        ordered = compute_round_robin_order(
            task_ids,
            current_task_id="t0",
            roster_ids=["alice", "bob", "carol"],
            queue_assignments=assignments,
        )
        # Current track t0 is locked; next turn after alice is bob -> carol -> alice -> alice
        self.assertEqual(ordered, ["t0", "t3", "t4", "t1", "t2"])


class CoverRewriteTests(unittest.TestCase):
    def test_rewrites_supported_media_prefixes_only(self):
        self.assertEqual(
            rewrite_cover_url("http://127.0.0.1:8004/media/Artist/Album/Song/cover.jpg?v=123", 128),
            "/rapi/cover/default/Artist/Album/Song/cover.jpg?w=128&v=123",
        )
        self.assertEqual(
            rewrite_cover_url("/media-roots/2/Artist/Album/Song/cover.png", 256),
            "/rapi/cover/root-2/Artist/Album/Song/cover.png?w=256",
        )
        self.assertEqual(
            rewrite_cover_url("/media-midi/A/Artist/Album/Song/cover.webp?v=9", 99),
            "/rapi/cover/midi/A/Artist/Album/Song/cover.webp?w=128&v=9",
        )
        self.assertIsNone(rewrite_cover_url("https://example.com/evil.jpg", 128))
        self.assertIsNone(rewrite_cover_url("/api/settings", 128))


class PartyRemoteSecurityAndFlowTests(unittest.TestCase):
    def setUp(self) -> None:
        _reset_party_hub()
        self._orig_karaoke = list(queue_manager.karaoke_queue)
        self._orig_queue = list(queue_manager.queue)
        queue_manager.karaoke_queue = []
        queue_manager.queue = []
        self.remote_app = create_remote_app()
        self.client = TestClient(self.remote_app)
        self.host_client = TestClient(main_app)

    def tearDown(self) -> None:
        queue_manager.karaoke_queue = self._orig_karaoke
        queue_manager.queue = self._orig_queue
        _reset_party_hub()

    def _activate(self, port: int = 8040) -> str:
        asyncio.run(party_hub.activate(port, selected_ip="192.168.1.25"))
        return party_hub.token

    def test_strict_allowlist_blocks_desktop_endpoints_on_lan_app(self):
        token = self._activate()
        headers = {"X-Party-Token": token}
        for forbidden_path in (
            "/api/settings",
            "/api/fs/list",
            "/api/songs",
            "/api/queue",
            "/api/logs",
            "/api/profiles",
            "/api/party-remote/status",
            "/media/anything.mp3",
            "/docs",
            "/openapi.json",
        ):
            resp = self.client.get(forbidden_path, headers=headers)
            self.assertEqual(resp.status_code, 404, f"Expected 404 for {forbidden_path}, got {resp.status_code}")

        health = self.client.get("/rapi/health")
        self.assertEqual(health.status_code, 200)
        self.assertIn("default-src 'self'", health.headers.get("content-security-policy", ""))
        self.assertEqual(health.headers.get("x-content-type-options"), "nosniff")

    def test_token_auth_and_rotation_immediately_revokes_old_tokens(self):
        token1 = self._activate()

        self.assertEqual(self.client.get("/rapi/session").status_code, 401)
        self.assertEqual(
            self.client.get("/rapi/session", headers={"X-Party-Token": "wrong"}).status_code,
            401,
        )

        # Cookie auth via /rapi/auth
        auth_resp = self.client.post("/rapi/auth", json={"token": token1})
        self.assertEqual(auth_resp.status_code, 200)
        self.assertEqual(self.client.get("/rapi/session").status_code, 200)

        # Rotate token -> old token & cookie must immediately fail with 401
        token2 = asyncio.run(party_hub.rotate_token())
        self.assertNotEqual(token1, token2)
        self.assertEqual(
            self.client.get("/rapi/session", headers={"X-Party-Token": token1}).status_code,
            401,
        )
        self.assertEqual(self.client.get("/rapi/session").status_code, 401)
        self.assertEqual(
            self.client.get("/rapi/session", headers={"X-Party-Token": token2}).status_code,
            200,
        )

    def test_cover_endpoint_serves_resized_images_only_and_blocks_audio_or_json(self):
        token = self._activate()
        headers = {"X-Party-Token": token}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            song_dir = root / "Artist" / "Album" / "Track"
            song_dir.mkdir(parents=True)
            img_path = song_dir / "cover.jpg"
            Image.new("RGB", (512, 512), color=(40, 80, 120)).save(img_path, format="JPEG")
            (song_dir / "track.opus").write_bytes(b"OggS-fake-audio")
            (song_dir / ".kanta.json").write_text('{"secret":true}', encoding="utf-8")

            with patch("app.services.party.gateway.get_output_dir", return_value=root):
                ok = self.client.get(
                    "/rapi/cover/default/Artist/Album/Track/cover.jpg?w=128",
                    headers=headers,
                )
                self.assertEqual(ok.status_code, 200)
                self.assertTrue(ok.headers["content-type"].startswith("image/"))

                # Audio, sidecars, and traversal must be rejected
                self.assertEqual(
                    self.client.get(
                        "/rapi/cover/default/Artist/Album/Track/track.opus?w=128",
                        headers=headers,
                    ).status_code,
                    404,
                )
                self.assertEqual(
                    self.client.get(
                        "/rapi/cover/default/Artist/Album/Track/.kanta.json?w=128",
                        headers=headers,
                    ).status_code,
                    404,
                )
                self.assertEqual(
                    self.client.get(
                        "/rapi/cover/default/../../etc/passwd?w=128",
                        headers=headers,
                    ).status_code,
                    404,
                )

    def test_songs_endpoint_strips_internal_paths_and_stems(self):
        token = self._activate()
        fake_page = {
            "items": [
                {
                    "artist": "Queen",
                    "album": "A Night at the Opera",
                    "title": "Bohemian Rhapsody",
                    "display_artist": "Queen",
                    "display_album": "A Night at the Opera",
                    "display_title": "Bohemian Rhapsody",
                    "duration_seconds": 355.0,
                    "is_duet": False,
                    "vocal_min_hz": 130.8,
                    "vocal_max_hz": 587.3,
                    "cover_url": "/media/Queen/A Night at the Opera/Bohemian Rhapsody/cover.jpg?v=7",
                    "file_path": "C:/secret/path/track.flac",
                    "output_dir": "C:/secret/path",
                    "stems": [{"name": "Vocals.opus", "url": "/media/secret.opus"}],
                    "midi_url": "/media/secret.mid",
                }
            ],
            "total": 1,
        }
        with patch("app.services.party.gateway.library.get_songs_page", return_value=fake_page):
            resp = self.client.get(
                "/rapi/songs?q=bohemian",
                headers={"X-Party-Token": token},
            )
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["total"], 1)
        song = body["items"][0]
        self.assertEqual(song["display_title"], "Bohemian Rhapsody")
        self.assertEqual(
            song["cover_url"],
            "/rapi/cover/default/Queen/A Night at the Opera/Bohemian Rhapsody/cover.jpg?w=128&v=7",
        )
        for forbidden_key in ("file_path", "output_dir", "stems", "midi_url", "lyrics_url"):
            self.assertNotIn(forbidden_key, song)

    def test_guest_join_queue_limit_ownership_remove_and_command_gating(self):
        token = self._activate()
        party_hub.queue_limit_per_guest = 1

        with tempfile.TemporaryDirectory() as tmp:
            song_dir = Path(tmp) / "Artist" / "Album" / "Song A"
            song_dir.mkdir(parents=True)
            fake_ref = song_dir / "track.opus"
            fake_ref.write_bytes(b"fake")

            with (
                patch("app.services.party.state.profile_service.list_profiles", return_value=[]),
                patch("app.services.party.gateway.find_song_directory", return_value=(song_dir, Path(tmp), 0)),
                patch("app.services.party.gateway.library.reference_audio", return_value=fake_ref),
                patch("app.services.party.gateway.read_display_names", return_value={"title": "Song A", "artist": "Artist", "album": "Album"}),
                patch("app.services.party.gateway.read_duration", return_value=200.0),
                patch("app.services.party.gateway._schedule_queue_enrichment"),
                patch.object(queue_manager, "_save_state"),
            ):
                # Guest 1 joins
                join1 = self.client.post(
                    "/rapi/join",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                    json={"guest_name": "Alex", "voice_type": "Tenor"},
                )
                self.assertEqual(join1.status_code, 200)
                singer1 = join1.json()["singer"]
                self.assertEqual(singer1["name"], "Alex")
                self.assertTrue(singer1["isGuest"])

                # Guest 1 queues 1st song -> OK
                q1 = self.client.post(
                    "/rapi/queue",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                    json={
                        "artist": "Artist",
                        "album": "Album",
                        "title": "Song A",
                        "singer_id": singer1["id"],
                        "actor_name": "Alex",
                    },
                )
                self.assertEqual(q1.status_code, 202)
                task_id = q1.json()["task_id"]

                # Guest 1 queues 2nd song -> rejected by per-guest limit (429)
                q2 = self.client.post(
                    "/rapi/queue",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                    json={
                        "artist": "Artist",
                        "album": "Album",
                        "title": "Song B",
                        "singer_id": singer1["id"],
                    },
                )
                self.assertEqual(q2.status_code, 429)

                # In 'queue_only' preset, Guest 2 cannot remove Guest 1's song -> 403
                with patch("app.services.party.state.settings_service.update_ui_settings"):
                    asyncio.run(party_hub.update_config(permission_preset="queue_only"))
                del_other = self.client.delete(
                    f"/rapi/queue/{task_id}",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-2"},
                )
                self.assertEqual(del_other.status_code, 403)

                # Switch back to 'basic': allows removing any unplayed song and resolves signed-in singer name
                with patch("app.services.party.state.settings_service.update_ui_settings"):
                    asyncio.run(party_hub.update_config(permission_preset="basic"))

                # Earlier played song (before now_id) cannot be removed (409)
                old_items = [
                    {"task_id": task_id, "title": "Song A", "artist": "Artist", "album": "Album", "status": "completed"},
                    {"task_id": "t-now-next", "title": "Next", "artist": "Art", "album": "Alb", "status": "completed"},
                ]
                with patch.object(queue_manager, "get_queue_snapshot", unittest.mock.AsyncMock(return_value={"karaoke_queue": old_items})):
                    asyncio.run(party_hub.update_now_playing({"task_id": "t-now-next", "is_playing": True}))
                    del_played = self.client.delete(
                        f"/rapi/queue/{task_id}",
                        headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                    )
                    self.assertEqual(del_played.status_code, 409)

                # Currently playing song (task_id == now_id) CAN be removed and resolves signed-in singer name ("Alex", NOT "Guest")
                asyncio.run(party_hub.update_now_playing({"task_id": task_id, "is_playing": True}))
                host_q_del = party_hub.subscribe_host()
                try:
                    del_own = self.client.delete(
                        f"/rapi/queue/{task_id}",
                        headers={
                            "X-Party-Token": token,
                            "X-Party-Client-Id": "phone-1",
                            "X-Party-Singer-Id": singer1["id"],
                        },
                    )
                    self.assertEqual(del_own.status_code, 200)
                    rem_events = []
                    while not host_q_del.empty():
                        rem_events.append(host_q_del.get_nowait())
                    rem_activity = next(
                        (e for e in rem_events if e.get("type") == "remote_activity" and e["payload"].get("kind") == "song_removed"),
                        None,
                    )
                    self.assertIsNotNone(rem_activity)
                    self.assertEqual(rem_activity["payload"]["actor_name"], "Alex")
                    self.assertIn("Alex removed", rem_activity["payload"]["message"])
                finally:
                    party_hub.unsubscribe_host(host_q_del)

        # Default preset is 'basic': allows play_pause, key_up, playback_mode_set, melody_guide_toggle, blocks audio_mix
        host_q = party_hub.subscribe_host()
        try:
            cmd_basic_ok = self.client.post(
                "/rapi/command",
                headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                json={"action": "play_pause", "actor_name": "Alex"},
            )
            self.assertEqual(cmd_basic_ok.status_code, 202)
            event = host_q.get_nowait()
            self.assertEqual(event["type"], "host_command")
            self.assertEqual(event["payload"]["action"], "play_pause")

            for mode_act, mode_payload in (
                ("playback_mode_set", {"mode": "midi"}),
                ("melody_guide_toggle", {}),
                ("melody_guide_volume", {"volume": 0.4}),
            ):
                r_m = self.client.post(
                    "/rapi/command",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                    json={"action": mode_act, "payload": mode_payload, "actor_name": "Alex"},
                )
                self.assertEqual(r_m.status_code, 202)
            while not host_q.empty():
                host_q.get_nowait()

            cmd_mix_blocked = self.client.post(
                "/rapi/command",
                headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                json={"action": "mix_vocals_volume", "payload": {"value": 0.5}, "actor_name": "Alex"},
            )
            self.assertEqual(cmd_mix_blocked.status_code, 403)
            cmd_stem_blocked = self.client.post(
                "/rapi/command",
                headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                json={"action": "mix_instrument_stem_volume", "payload": {"stem_id": "drums", "volume": 0.5}, "actor_name": "Alex"},
            )
            self.assertEqual(cmd_stem_blocked.status_code, 403)

            # Switch to queue_only -> play_pause and melody_guide_toggle are blocked with 403
            with patch("app.services.party.state.settings_service.update_ui_settings"):
                asyncio.run(party_hub.update_config(permission_preset="queue_only"))
            cmd_blocked = self.client.post(
                "/rapi/command",
                headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                json={"action": "play_pause", "actor_name": "Alex"},
            )
            self.assertEqual(cmd_blocked.status_code, 403)
            cmd_mode_blocked = self.client.post(
                "/rapi/command",
                headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                json={"action": "playback_mode_set", "payload": {"mode": "midi"}, "actor_name": "Alex"},
            )
            self.assertEqual(cmd_mode_blocked.status_code, 403)

            # Switch to full preset -> key_up accepted
            with patch("app.services.party.state.settings_service.update_ui_settings"):
                asyncio.run(party_hub.update_config(permission_preset="full"))
            # Drain status_changed events emitted by update_config
            while not host_q.empty():
                host_q.get_nowait()
            cmd_ok = self.client.post(
                "/rapi/command",
                headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                json={"action": "key_up", "actor_name": "Alex"},
            )
            self.assertEqual(cmd_ok.status_code, 202)
            event2 = host_q.get_nowait()
            self.assertEqual(event2["type"], "host_command")
            self.assertEqual(event2["payload"]["action"], "key_up")
            self.assertEqual(event2["payload"]["actor_name"], "Alex")

            for full_act, full_payload in (
                ("voice_fx_auto_follow_toggle", {}),
                ("voice_fx_preset_set", {"preset": "studio"}),
                ("mix_instrument_stem_volume", {"stem_id": "drums", "volume": 0.4}),
            ):
                r_f = self.client.post(
                    "/rapi/command",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                    json={"action": full_act, "payload": full_payload, "actor_name": "Alex"},
                )
                self.assertEqual(r_f.status_code, 202)
            while not host_q.empty():
                host_q.get_nowait()

            # Unknown action rejected with 400
            cmd_bad = self.client.post(
                "/rapi/command",
                headers={"X-Party-Token": token, "X-Party-Client-Id": "phone-1"},
                json={"action": "delete_library"},
            )
            self.assertEqual(cmd_bad.status_code, 400)
        finally:
            party_hub.unsubscribe_host(host_q)

    def test_host_pin_lifecycle_granular_overrides_and_remote_admin(self):
        token = self._activate()
        headers = {
            "X-Party-Token": token,
            "X-Party-Client-Id": "host-phone",
            "X-Party-Singer-Id": "alice",
        }
        # Without a Host PIN, remote host unlock and admin permission updates are blocked (403)
        self.assertEqual(
            self.client.post("/rapi/host-auth", headers=headers, json={"pin": "1234"}).status_code,
            403,
        )
        self.assertEqual(
            self.client.patch(
                "/rapi/admin/permissions",
                headers=headers,
                json={"permission_preset": "queue_only"},
            ).status_code,
            403,
        )

        # Desktop sets Host PIN via loopback route
        with patch("app.services.party.state.settings_service.set_party_remote_pin_record"):
            set_pin = self.host_client.put("/api/party-remote/host-pin", json={"pin": "2468"})
            self.assertEqual(set_pin.status_code, 200)
            self.assertTrue(set_pin.json()["has_host_pin"])

        # Wrong PIN returns 401; after 5 failed attempts next try returns 429 lockout
        for _ in range(5):
            bad = self.client.post("/rapi/host-auth", headers=headers, json={"pin": "0000"})
            self.assertEqual(bad.status_code, 401)
        locked = self.client.post("/rapi/host-auth", headers=headers, json={"pin": "0000"})
        self.assertEqual(locked.status_code, 429)

        # Different client with valid PIN unlocks Host Mode
        host2_headers = {
            "X-Party-Token": token,
            "X-Party-Client-Id": "host-phone-2",
            "X-Party-Singer-Id": "alice",
        }
        ok = self.client.post("/rapi/host-auth", headers=host2_headers, json={"pin": "2468"})
        self.assertEqual(ok.status_code, 200)
        self.assertTrue(ok.json()["host_unlocked"])

        # Unlocked host sees admin_config & full effective permissions
        sess = self.client.get("/rapi/session", headers=host2_headers).json()
        self.assertTrue(sess["host_unlocked"])
        self.assertTrue(sess["effective_permissions"]["party_manage"])
        self.assertTrue(sess["effective_permissions"]["queue_reassign"])
        self.assertIn("admin_config", sess)

        # Unlocked host updates global preset and grants per-user elevated permission to 'bob'
        with patch("app.services.party.state.settings_service.update_ui_settings"):
            adm = self.client.patch(
                "/rapi/admin/permissions",
                headers=host2_headers,
                json={
                    "permission_preset": "queue_only",
                    "user_permissions": {
                        "bob": {"overrides": {"queue_reassign": True, "audio_mix": True}},
                    },
                },
            )
            self.assertEqual(adm.status_code, 200)
            self.assertEqual(party_hub.permission_preset, "queue_only")

        # Bob now has elevated queue_reassign & audio_mix despite global queue_only preset
        bob_sess = self.client.get(
            "/rapi/session",
            headers={
                "X-Party-Token": token,
                "X-Party-Client-Id": "bob-phone",
                "X-Party-Singer-Id": "bob",
            },
        ).json()
        self.assertFalse(bob_sess["effective_permissions"]["playback_play_pause"])
        self.assertTrue(bob_sess["effective_permissions"]["queue_reassign"])
        self.assertTrue(bob_sess["effective_permissions"]["audio_mix"])

        # Rotating token revokes host unlock
        token2 = asyncio.run(party_hub.rotate_token())
        sess_after = self.client.get(
            "/rapi/session",
            headers={"X-Party-Token": token2, "X-Party-Client-Id": "host-phone-2"},
        ).json()
        self.assertFalse(sess_after["host_unlocked"])

    def test_duet_queue_reassign_reorder_range_edit_and_best_fit_browse(self):
        token = self._activate()
        with patch("app.services.party.state.settings_service.set_party_remote_pin_record"):
            self.host_client.put("/api/party-remote/host-pin", json={"pin": "9999"})

        # Best voice fit sort + filters forwarded to library.get_songs_page
        with patch(
            "app.services.party.gateway.library.get_songs_page",
            return_value={"items": [], "total": 0},
        ) as mock_page:
            r1 = self.client.get(
                "/rapi/songs?sort=best-fit&natural_fit=true&lyrics_filter=duet&source_filter=audio&language=en&singer_min_hz=130&singer_max_hz=523",
                headers={"X-Party-Token": token},
            )
            self.assertEqual(r1.status_code, 200)
            kwargs = mock_page.call_args.kwargs
            self.assertEqual(kwargs["sort"], "best-fit")
            self.assertTrue(kwargs["natural_fit_only"])
            self.assertEqual(kwargs["lyrics_filter"], "duet")
            self.assertEqual(kwargs["source_filter"], "audio")
            self.assertEqual(kwargs["language"], "en")

            # Legacy 'voice_fit' alias also maps cleanly to 'best-fit'
            self.client.get("/rapi/songs?sort=voice_fit", headers={"X-Party-Token": token})
            self.assertEqual(mock_page.call_args.kwargs["sort"], "best-fit")

        # Languages endpoint (normalizes dict & str shapes)
        with patch(
            "app.services.party.gateway.library.list_languages",
            return_value=[{"language": "en", "count": 12}, {"language": "ja", "count": 4}],
        ):
            langs = self.client.get("/rapi/languages", headers={"X-Party-Token": token})
            self.assertEqual(langs.status_code, 200)
            self.assertEqual(
                langs.json()["languages"],
                [{"language": "en", "count": 12}, {"language": "ja", "count": 4}],
            )

        # Artists, albums, genres, and group-songs endpoints
        with (
            patch(
                "app.services.party.gateway.library.get_artists_page",
                return_value={
                    "items": [
                        {
                            "key": "queen",
                            "artist": "Queen",
                            "display_artist": "Queen",
                            "cover_url": "/media/Queen/Album/Song/cover.jpg",
                            "song_count": 3,
                            "album_count": 1,
                            "year": 1975,
                        }
                    ],
                    "total": 1,
                },
            ),
            patch(
                "app.services.party.gateway.library.get_albums_page",
                return_value={
                    "items": [
                        {
                            "key": "queen\u0000opera",
                            "artist": "Queen",
                            "album": "A Night at the Opera",
                            "display_artist": "Queen",
                            "display_album": "A Night at the Opera",
                            "cover_url": "/media/Queen/Album/Song/cover.jpg",
                            "song_count": 3,
                            "year": 1975,
                        }
                    ],
                    "total": 1,
                },
            ),
            patch(
                "app.services.party.gateway.library.get_genres_page",
                return_value={
                    "items": [
                        {
                            "key": "rock",
                            "display_genre": "Rock",
                            "cover_urls": ["/media/Queen/Album/Song/cover.jpg"],
                            "song_count": 5,
                            "year": 1975,
                        }
                    ],
                    "total": 1,
                },
            ),
            patch(
                "app.services.party.gateway.library.get_group_songs",
                return_value=[{"artist": "Queen", "album": "Opera", "title": "Bohemian", "cover_url": "/media/Queen/Album/Song/cover.jpg"}],
            ),
        ):
            ra = self.client.get("/rapi/artists?q=queen", headers={"X-Party-Token": token})
            self.assertEqual(ra.status_code, 200)
            self.assertEqual(ra.json()["items"][0]["cover_url"], "/rapi/cover/default/Queen/Album/Song/cover.jpg?w=384")
            ral = self.client.get("/rapi/albums?q=opera", headers={"X-Party-Token": token})
            self.assertEqual(ral.status_code, 200)
            rg = self.client.get("/rapi/genres", headers={"X-Party-Token": token})
            self.assertEqual(rg.status_code, 200)
            self.assertEqual(len(rg.json()["items"][0]["cover_urls"]), 1)
            rgs = self.client.get("/rapi/group-songs?kind=artist&key=queen", headers={"X-Party-Token": token})
            self.assertEqual(rgs.status_code, 200)
            self.assertEqual(rgs.json()["items"][0]["display_title"], "Bohemian")
            rgs_alb = self.client.get(
                "/rapi/group-songs?kind=album&artist=Queen&album=A%20Night%20at%20the%20Opera",
                headers={"X-Party-Token": token},
            )
            self.assertEqual(rgs_alb.status_code, 200)

        # Duet queueing, song reassignment (host-gated by default), and manual vocal range editing
        with tempfile.TemporaryDirectory() as tmp:
            song_dir = Path(tmp) / "Artist" / "Album" / "Duet Song"
            song_dir.mkdir(parents=True)
            fake_ref = song_dir / "track.opus"
            fake_ref.write_bytes(b"fake")

            with (
                patch("app.services.party.state.profile_service.list_profiles", return_value=[]),
                patch("app.services.party.gateway.find_song_directory", return_value=(song_dir, Path(tmp), 0)),
                patch("app.services.party.gateway.library.reference_audio", return_value=fake_ref),
                patch("app.services.party.gateway.read_display_names", return_value={"title": "Duet Song", "artist": "Artist", "album": "Album"}),
                patch("app.services.party.gateway.read_duration", return_value=210.0),
                patch("app.services.party.gateway._schedule_queue_enrichment"),
                patch.object(queue_manager, "_save_state"),
            ):
                s1 = self.client.post(
                    "/rapi/join",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "p1"},
                    json={"guest_name": "Mia", "voice_type": "Alto"},
                ).json()["singer"]
                s2 = self.client.post(
                    "/rapi/join",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "p2"},
                    json={"guest_name": "Leo", "voice_type": "Tenor"},
                ).json()["singer"]

                # Queue duet with secondary_singer_id
                qd = self.client.post(
                    "/rapi/queue",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "p1", "X-Party-Singer-Id": s1["id"]},
                    json={
                        "artist": "Artist",
                        "album": "Album",
                        "title": "Duet Song",
                        "singer_id": s1["id"],
                        "secondary_singer_id": s2["id"],
                        "actor_name": "Mia",
                    },
                )
                self.assertEqual(qd.status_code, 202)
                tid = qd.json()["task_id"]
                self.assertEqual(party_hub.queue_assignments[tid]["primarySingerId"], s1["id"])
                self.assertEqual(party_hub.queue_assignments[tid]["secondarySingerId"], s2["id"])

                # In 'queue_only', guest cannot reassign -> 403; in default 'basic', guest CAN reassign -> 200
                with patch("app.services.party.state.settings_service.update_ui_settings"):
                    asyncio.run(party_hub.update_config(permission_preset="queue_only"))
                denied = self.client.patch(
                    f"/rapi/queue/{tid}/assignment",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "p1", "X-Party-Singer-Id": s1["id"]},
                    json={"primary_singer_id": s2["id"], "secondary_singer_id": s1["id"]},
                )
                self.assertEqual(denied.status_code, 403)

                with patch("app.services.party.state.settings_service.update_ui_settings"):
                    asyncio.run(party_hub.update_config(permission_preset="basic"))
                reassigned_basic = self.client.patch(
                    f"/rapi/queue/{tid}/assignment",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "p1", "X-Party-Singer-Id": s1["id"]},
                    json={"primary_singer_id": s2["id"], "secondary_singer_id": s1["id"]},
                )
                self.assertEqual(reassigned_basic.status_code, 200)

                # Unlock host -> reassignment with priority part succeeds
                self.client.post(
                    "/rapi/host-auth",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "p1"},
                    json={"pin": "9999"},
                )
                reassigned = self.client.patch(
                    f"/rapi/queue/{tid}/assignment",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "p1", "X-Party-Singer-Id": s1["id"]},
                    json={
                        "primary_singer_id": s2["id"],
                        "secondary_singer_id": s1["id"],
                        "priority_singer_id": s1["id"],
                    },
                )
                self.assertEqual(reassigned.status_code, 200)
                self.assertEqual(party_hub.queue_assignments[tid]["primarySingerId"], s2["id"])
                self.assertEqual(party_hub.queue_assignments[tid]["prioritySingerId"], s1["id"])

                # Manual vocal range + comfort range note editing
                rng = self.client.patch(
                    "/rapi/profile/range",
                    headers={"X-Party-Token": token, "X-Party-Client-Id": "p2", "X-Party-Singer-Id": s2["id"]},
                    json={
                        "singer_id": s2["id"],
                        "min_note": "C3",
                        "max_note": "A4",
                        "tessitura_min_note": "E3",
                        "tessitura_max_note": "F4",
                    },
                )
                self.assertEqual(rng.status_code, 200)
                updated = rng.json()["singer"]
                self.assertEqual(updated["minNote"], "C3")
                self.assertEqual(updated["maxNote"], "A4")
                self.assertAlmostEqual(updated["minHz"], 130.81, places=1)
                self.assertAlmostEqual(updated["maxHz"], 440.0, places=1)
                self.assertAlmostEqual(updated["tessituraMinHz"], 164.81, places=1)
                self.assertAlmostEqual(updated["tessituraMaxHz"], 349.23, places=1)

    def test_host_profile_guard_profile_edit_promote_reorder_and_metadata_edit(self):
        token = self._activate()
        host_prof = {
            "id": "host-prof-1",
            "name": "Scott",
            "initials": "S",
            "avatar": None,
            "accentColor": "#4a8f8c",
            "voiceType": "Baritone",
            "voiceCharacter": "male",
            "minHz": 98.0,
            "maxHz": 392.0,
            "minNote": "G2",
            "maxNote": "G4",
            "tessituraMinHz": 123.47,
            "tessituraMaxHz": 293.66,
            "isGuest": False,
        }
        party_hub.host_profile_id = "host-prof-1"
        party_hub.roster = [dict(host_prof)]
        with patch("app.services.party.state.settings_service.set_party_remote_pin_record"):
            self.host_client.put("/api/party-remote/host-pin", json={"pin": "7777"})

        guest_headers = {"X-Party-Token": token, "X-Party-Client-Id": "g-phone"}
        with patch("app.services.party.state.profile_service.list_profiles", return_value=[host_prof]):
            # Non-unlocked user cannot sign in as Host profile or edit Host profile
            deny_join = self.client.post(
                "/rapi/join",
                headers=guest_headers,
                json={"profile_id": "host-prof-1"},
            )
            self.assertEqual(deny_join.status_code, 403)

            deny_range = self.client.patch(
                "/rapi/profile/range",
                headers={**guest_headers, "X-Party-Singer-Id": "host-prof-1"},
                json={"singer_id": "host-prof-1", "min_note": "C3", "max_note": "G4"},
            )
            self.assertEqual(deny_range.status_code, 403)

            # Unlock Host -> Host sign-in and edit succeed
            self.client.post("/rapi/host-auth", headers=guest_headers, json={"pin": "7777"})
            ok_join = self.client.post(
                "/rapi/join",
                headers=guest_headers,
                json={"profile_id": "host-prof-1"},
            )
            self.assertEqual(ok_join.status_code, 200)

        # Guest 2 edits own name/color/avatar, cannot promote without Host unlock (even with co_host)
        p2_headers = {"X-Party-Token": token, "X-Party-Client-Id": "p2-phone"}
        with patch("app.services.party.state.profile_service.list_profiles", return_value=[]):
            g2 = self.client.post(
                "/rapi/join",
                headers=p2_headers,
                json={"guest_name": "Nina", "voice_type": "Alto"},
            ).json()["singer"]
            p2_headers["X-Party-Singer-Id"] = g2["id"]

            upd = self.client.patch(
                "/rapi/profile",
                headers=p2_headers,
                json={
                    "singer_id": g2["id"],
                    "name": "Nina K",
                    "accent_color": "#d4844a",
                    "avatar": "data:image/png;base64,iVBORw0KGgo=",
                    "voice_character": "female",
                },
            )
            self.assertEqual(upd.status_code, 200)
            self.assertEqual(upd.json()["singer"]["name"], "Nina K")
            self.assertEqual(upd.json()["singer"]["accentColor"], "#d4844a")
            self.assertEqual(upd.json()["singer"]["voiceCharacter"], "female")

            with patch("app.services.party.state.settings_service.update_ui_settings"):
                asyncio.run(party_hub.update_config(permission_preset="co_host"))
            deny_promote = self.client.post(
                "/rapi/profile/promote",
                headers=p2_headers,
                json={"singer_id": g2["id"]},
            )
            self.assertEqual(deny_promote.status_code, 403)

        # Host-unlocked client promotes Guest -> saved household profile
        with patch("app.services.party.state.profile_service.upsert_profile", side_effect=lambda p: {**p, "isGuest": False}) as mock_up:
            ok_promote = self.client.post(
                "/rapi/profile/promote",
                headers=guest_headers,
                json={"singer_id": g2["id"], "actor_name": "Scott"},
            )
            self.assertEqual(ok_promote.status_code, 200)
            self.assertFalse(ok_promote.json()["singer"]["isGuest"])
            self.assertTrue(mock_up.called)

        # Drag-and-drop reorder updates upcoming order and locks playing item against /move
        queue_manager.karaoke_queue = [
            QueueItem(
                task_id="t1", artist="A", album="B", title="Song 1",
                raw_artist="A", raw_album="B", raw_title="Song 1", file_path="f1",
                priority=QueuePriority.KARAOKE,
            ),
            QueueItem(
                task_id="t2", artist="A", album="B", title="Song 2",
                raw_artist="A", raw_album="B", raw_title="Song 2", file_path="f2",
                priority=QueuePriority.KARAOKE,
            ),
            QueueItem(
                task_id="t3", artist="A", album="B", title="Song 3",
                raw_artist="A", raw_album="B", raw_title="Song 3", file_path="f3",
                priority=QueuePriority.KARAOKE,
            ),
        ]
        asyncio.run(party_hub.update_now_playing({"task_id": "t1", "is_playing": True}))
        with patch.object(queue_manager, "_save_state"):
            reord = self.client.patch(
                "/rapi/queue/reorder",
                headers=guest_headers,
                json={"task_ids": ["t1", "t3", "t2"]},
            )
            self.assertEqual(reord.status_code, 200)
            self.assertEqual([q.task_id for q in queue_manager.karaoke_queue], ["t1", "t3", "t2"])
            mv_playing = self.client.post(
                "/rapi/queue/t1/move",
                headers=guest_headers,
                json={"direction": "down"},
            )
            self.assertEqual(mv_playing.status_code, 409)

        # Metadata editing permission check: basic blocks (403), Host allows
        with patch("app.services.party.state.settings_service.update_ui_settings"):
            asyncio.run(party_hub.update_config(permission_preset="basic"))
        deny_meta = self.client.patch(
            "/rapi/songs/metadata",
            headers=p2_headers,
            json={
                "target_artist": "A",
                "target_album": "B",
                "target_title": "S",
                "title": "New Title",
            },
        )
        self.assertEqual(deny_meta.status_code, 403)

        with (
            patch("app.routes._song_lookup.locate_song", return_value=(Path("dummy"), Path("."), 0)),
            patch("app.routes.songs._resolve_existing_display_names", return_value=("A", "B", "S")),
            patch("app.routes.songs._apply_metadata", return_value=Path("dummy")),
            patch("app.services.party.gateway.queue_manager.update_processed_song_metadata"),
            patch("app.services.party.gateway.library.invalidate"),
            patch(
                "app.services.party.gateway.library.get_indexed_song",
                return_value={
                    "artist": "A",
                    "album": "B",
                    "title": "New Title",
                    "display_title": "New Title",
                    "cover_url": "/media/A/B/New%20Title/cover.jpg",
                },
            ),
        ):
            host_q_meta = party_hub.subscribe_host()
            try:
                ok_meta = self.client.patch(
                    "/rapi/songs/metadata",
                    headers=guest_headers,
                    json={
                        "target_artist": "A",
                        "target_album": "B",
                        "target_title": "S",
                        "title": "New Title",
                    },
                )
                self.assertEqual(ok_meta.status_code, 200)
                self.assertEqual(ok_meta.json()["song"]["display_title"], "New Title")
                meta_ev = next(
                    (ev for ev in [host_q_meta.get_nowait() for _ in range(host_q_meta.qsize())] if ev.get("type") == "remote_activity"),
                    None,
                )
                self.assertIsNotNone(meta_ev)
                # Toast cover_url must preserve raw /media/... path for desktop host (not /rapi/cover/...)
                self.assertEqual(meta_ev["payload"]["cover_url"], "/media/A/B/New%20Title/cover.jpg")
            finally:
                party_hub.unsubscribe_host(host_q_meta)

        # Cover preview proxy rejects untrusted external URLs (400)
        bad_preview = self.client.get(
            "/rapi/cover-preview?url=https://evil.example.com/x.jpg",
            headers=guest_headers,
        )
        self.assertEqual(bad_preview.status_code, 400)

        # Granular lyrics search/apply permission check & flow
        deny_lyr = self.client.post(
            "/rapi/songs/lyrics/search",
            headers=p2_headers,
            json={"target_artist": "A", "target_album": "B", "target_title": "S"},
        )
        self.assertEqual(deny_lyr.status_code, 403)

        with tempfile.TemporaryDirectory() as lyr_tmp:
            song_dir = Path(lyr_tmp) / "A" / "B" / "S"
            song_dir.mkdir(parents=True)
            with (
                patch("app.routes._song_lookup.locate_song", return_value=(song_dir, Path(lyr_tmp), 0)),
                patch("app.services.media.enrichment.song_names_and_duration", return_value=({"artist": "A", "album": "B", "title": "S"}, 200.0)),
                patch(
                    "app.services.lyrics.service.find_all_lyrics_candidates",
                    return_value=[{"provider": "lrclib", "format": "lrc", "sync_level": "line", "score": 95, "content": "[00:05.00]Hello world", "preview": "Hello world"}],
                ),
                patch("app.services.media.enrichment.reconcile_midi_if_present"),
                patch("app.services.party.gateway.library.invalidate"),
                patch(
                    "app.services.party.gateway.library.get_indexed_song",
                    return_value={"artist": "A", "album": "B", "title": "S", "display_title": "S", "lyrics_level": "line"},
                ),
            ):
                ls = self.client.post(
                    "/rapi/songs/lyrics/search",
                    headers=guest_headers,
                    json={"target_artist": "A", "target_album": "B", "target_title": "S", "mode": "lrc"},
                )
                self.assertEqual(ls.status_code, 200)
                self.assertTrue(ls.json()["found"])

                la = self.client.put(
                    "/rapi/songs/lyrics/apply",
                    headers=guest_headers,
                    json={
                        "target_artist": "A",
                        "target_album": "B",
                        "target_title": "S",
                        "format": "lrc",
                        "content": "[00:05.00]Hello world\n",
                        "actor_name": "Scott",
                    },
                )
                self.assertEqual(la.status_code, 200)
                self.assertEqual(la.json()["lyrics_level"], "line")
                self.assertTrue((song_dir / "lyrics" / "S.lrc").is_file())


class PartyGatewayLifecycleTests(unittest.TestCase):
    def setUp(self) -> None:
        _reset_party_hub()

    def tearDown(self) -> None:
        _reset_party_hub()

    def test_on_demand_lan_gateway_starts_serves_allowlist_and_stops_cleanly(self):
        import httpx

        async def _run() -> None:
            gw = PartyGatewayManager()
            port = await gw.start(preferred_port=0)
            try:
                self.assertTrue(gw.is_running)
                self.assertTrue(party_hub.enabled)
                self.assertGreater(port, 0)

                async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=5.0) as http:
                    r_health = await http.get("/rapi/health")
                    self.assertEqual(r_health.status_code, 200)
                    self.assertTrue(r_health.json()["ok"])

                    r_blocked = await http.get("/api/settings")
                    self.assertEqual(r_blocked.status_code, 404)

                    r_unauth = await http.get("/rapi/session")
                    self.assertEqual(r_unauth.status_code, 401)
            finally:
                await gw.stop()

            self.assertFalse(gw.is_running)
            self.assertFalse(party_hub.enabled)

            # Port should no longer accept connections
            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=1.0) as http:
                with self.assertRaises(httpx.HTTPError):
                    await http.get("/rapi/health")

        asyncio.run(_run())

    def test_sse_stream_emits_state_and_revoked_on_token_rotation(self):
        import httpx

        async def _run() -> None:
            gw = PartyGatewayManager()
            port = await gw.start(preferred_port=0)
            token = party_hub.token
            received_events: list[str] = []
            try:
                async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=5.0) as http:
                    async with http.stream(
                        "GET",
                        f"/rapi/stream?t={token}&client_id=phone-sse-1",
                    ) as resp:
                        self.assertEqual(resp.status_code, 200)
                        async for line in resp.aiter_lines():
                            if line.startswith("event: "):
                                ev = line[len("event: ") :].strip()
                                received_events.append(ev)
                                if ev == "state":
                                    self.assertEqual(len(party_hub._connected_clients), 1)
                                    await party_hub.rotate_token()
                                elif ev == "revoked":
                                    break
            finally:
                await gw.stop()

            self.assertIn("state", received_events)
            self.assertIn("revoked", received_events)
            self.assertEqual(len(party_hub._connected_clients), 0)

        asyncio.run(_run())

    def test_live_windows_lan_discovery_runs_cleanly(self):
        from app.services.party.network import discover_lan_interfaces

        result = discover_lan_interfaces()
        self.assertIn("interfaces", result)
        self.assertIn("recommended_ip", result)
        self.assertIsInstance(result["interfaces"], list)

    def test_loopback_host_routes_config_state_and_now_playing(self):
        host_client = TestClient(main_app)
        status = host_client.get("/api/party-remote/status")
        self.assertEqual(status.status_code, 200)
        self.assertFalse(status.json()["enabled"])

        # Rotating while disabled must return 409
        rot_disabled = host_client.post("/api/party-remote/rotate")
        self.assertEqual(rot_disabled.status_code, 409)

        with patch("app.services.party.state.settings_service.update_ui_settings"):
            cfg = host_client.patch(
                "/api/party-remote/config",
                json={"permission_mode": "full", "queue_limit_per_guest": 3},
            )
            self.assertEqual(cfg.status_code, 200)
            self.assertEqual(cfg.json()["permission_mode"], "full")
            self.assertEqual(cfg.json()["queue_limit_per_guest"], 3)

        hs = host_client.put(
            "/api/party-remote/host-state",
            json={
                "roster": [{"id": "s1", "name": "Mia", "accentColor": "#4a8f8c", "voiceType": "Alto"}],
                "round_robin_enabled": True,
            },
        )
        self.assertEqual(hs.status_code, 200)
        self.assertEqual(len(party_hub.roster), 1)
        self.assertTrue(party_hub.round_robin_enabled)

        np = host_client.put(
            "/api/party-remote/now-playing",
            json={
                "task_id": "t-99",
                "display_title": "Yesterday",
                "is_playing": True,
                "semitone_shift": -2,
                "lyrics_color_mode": "singer",
                "host_ui_scale": 1.25,
            },
        )
        self.assertEqual(np.status_code, 200)
        self.assertEqual(party_hub.now_playing["display_title"], "Yesterday")
        self.assertEqual(party_hub.now_playing["semitone_shift"], -2)
        self.assertEqual(party_hub.now_playing["lyrics_color_mode"], "singer")
        self.assertAlmostEqual(party_hub.now_playing["host_ui_scale"], 1.25, places=2)

    def test_duplicate_karaoke_queue_items_reorder_and_remote_commands(self):
        async def _run() -> None:
            queue_manager.karaoke_queue.clear()
            await party_hub.activate(8040, selected_ip="192.168.1.25")
            party_hub.host_profile_id = None
            await party_hub.update_config(permission_preset="full")

            with patch.object(queue_manager, "_save_state"):
                first = QueueItem(
                    task_id="dup-1",
                    file_path="song.mp3",
                    raw_title="Yesterday",
                    raw_artist="The Beatles",
                    raw_album="Help!",
                    title="Yesterday",
                    artist="The Beatles",
                    album="Help!",
                    priority=QueuePriority.KARAOKE,
                    status="completed",
                )
                second = QueueItem(
                    task_id="dup-2",
                    file_path="song.mp3",
                    raw_title="Yesterday",
                    raw_artist="The Beatles",
                    raw_album="Help!",
                    title="Yesterday",
                    artist="The Beatles",
                    album="Help!",
                    priority=QueuePriority.KARAOKE,
                    status="completed",
                )
                third = QueueItem(
                    task_id="dup-3",
                    file_path="song2.mp3",
                    raw_title="Hey Jude",
                    raw_artist="The Beatles",
                    raw_album="Singles",
                    title="Hey Jude",
                    artist="The Beatles",
                    album="Singles",
                    priority=QueuePriority.KARAOKE,
                    status="completed",
                )
                a1 = await queue_manager.add_karaoke_item(first)
                a2 = await queue_manager.add_karaoke_item(second)
                a3 = await queue_manager.add_karaoke_item(third)
                self.assertEqual(a1.task_id, "dup-1")
                self.assertEqual(a2.task_id, "dup-2")
                self.assertEqual(a3.task_id, "dup-3")
                self.assertEqual(len(queue_manager.karaoke_queue), 3)

                # Mark middle item (dup-2) as now playing. Previously played item (dup-1) can still be
                # reordered after dup-2 so it plays again, while dup-2 itself cannot be moved via /move.
                await party_hub.update_now_playing({"task_id": "dup-2", "is_playing": True})

            with patch.object(queue_manager, "_save_state"):
                client = TestClient(create_remote_app())
                headers = {"X-Party-Token": party_hub.token, "X-Party-Client-Id": "g-dup"}
                res = client.patch(
                    "/rapi/queue/reorder",
                    headers=headers,
                    json={"task_ids": ["dup-2", "dup-1", "dup-3"]},
                )
                self.assertEqual(res.status_code, 200)
                self.assertEqual(
                    [q.task_id for q in queue_manager.karaoke_queue],
                    ["dup-2", "dup-1", "dup-3"],
                )

                # Moving previously played dup-1 back to top after playing dup-2 succeeds via /move play_next
                mv_reset = client.patch(
                    "/rapi/queue/reorder",
                    headers=headers,
                    json={"task_ids": ["dup-1", "dup-2", "dup-3"]},
                )
                self.assertEqual(mv_reset.status_code, 200)
                mv_played = client.post(
                    "/rapi/queue/dup-1/move",
                    headers=headers,
                    json={"direction": "play_next", "actor_name": "Host"},
                )
                self.assertEqual(mv_played.status_code, 200)
                self.assertEqual(
                    [q.task_id for q in queue_manager.karaoke_queue],
                    ["dup-2", "dup-1", "dup-3"],
                )
                # Currently playing item itself stays locked against /move
                mv_now = client.post(
                    "/rapi/queue/dup-2/move",
                    headers=headers,
                    json={"direction": "down", "actor_name": "Host"},
                )
                self.assertEqual(mv_now.status_code, 409)

                # Test guide_source_set and lyrics_color_mode_set permissions in full preset
                r_guide = client.post(
                    "/rapi/command",
                    headers=headers,
                    json={"action": "guide_source_set", "payload": {"source": "melody"}},
                )
                self.assertEqual(r_guide.status_code, 202)
                r_color = client.post(
                    "/rapi/command",
                    headers=headers,
                    json={"action": "lyrics_color_mode_set", "payload": {"mode": "singer"}},
                )
                self.assertEqual(r_color.status_code, 202)

                # host_ui_scale_set is blocked even in full preset
                self.assertEqual(
                    client.post(
                        "/rapi/command",
                        headers=headers,
                        json={"action": "host_ui_scale_set", "payload": {"scale": 1.2}},
                    ).status_code,
                    403,
                )

                # basic preset allows guide_backing_volume but blocks host_ui_scale_set
                with patch("app.services.party.state.settings_service.update_ui_settings"):
                    await party_hub.update_config(permission_preset="basic")
                self.assertEqual(
                    client.post(
                        "/rapi/command",
                        headers=headers,
                        json={"action": "guide_backing_volume", "payload": {"volume": 0.4}},
                    ).status_code,
                    202,
                )
                self.assertEqual(
                    client.post(
                        "/rapi/command",
                        headers=headers,
                        json={"action": "host_ui_scale_set", "payload": {"scale": 1.2}},
                    ).status_code,
                    403,
                )

                # PIN-unlocked host phone can call host_ui_scale_set
                with patch("app.services.party.state.settings_service.update_ui_settings"):
                    await party_hub.set_host_pin("2468")
                auth_res = client.post("/rapi/host-auth", headers=headers, json={"pin": "2468"})
                self.assertEqual(auth_res.status_code, 200)
                self.assertEqual(
                    client.post(
                        "/rapi/command",
                        headers=headers,
                        json={"action": "host_ui_scale_set", "payload": {"scale": 1.2}},
                    ).status_code,
                    202,
                )
                with patch("app.services.party.state.settings_service.update_ui_settings"):
                    await party_hub.set_host_pin("")

                # Queue-only blocks guide_source_set, lyrics_color_mode_set, and guide_backing_volume
                with patch("app.services.party.state.settings_service.update_ui_settings"):
                    await party_hub.update_config(permission_preset="queue_only")
                self.assertEqual(
                    client.post(
                        "/rapi/command",
                        headers=headers,
                        json={"action": "guide_backing_volume", "payload": {"volume": 0.5}},
                    ).status_code,
                    403,
                )
                self.assertEqual(
                    client.post(
                        "/rapi/command",
                        headers=headers,
                        json={"action": "guide_source_set", "payload": {"source": "vocals"}},
                    ).status_code,
                    403,
                )
                self.assertEqual(
                    client.post(
                        "/rapi/command",
                        headers=headers,
                        json={"action": "lyrics_color_mode_set", "payload": {"mode": "white"}},
                    ).status_code,
                    403,
                )

        asyncio.run(_run())

    def test_remote_web_bundle_served_offline_with_strict_csp_and_zero_cdn_links(self):
        from app.services.party.gateway import resolve_remote_dist_dir

        dist_dir = resolve_remote_dist_dir()
        if dist_dir is None:
            self.skipTest("frontend/dist/remote/browser not built yet")

        asyncio.run(party_hub.activate(8040, selected_ip="192.168.1.25"))
        token = party_hub.token
        client = TestClient(create_remote_app())

        resp = client.get(f"/remote/?t={token}")
        self.assertEqual(resp.status_code, 200)
        self.assertIn("text/html", resp.headers.get("content-type", ""))
        self.assertIn("default-src 'self'", resp.headers.get("content-security-policy", ""))
        self.assertIn("<app-remote-root>", resp.text)
        # Verify zero external CDN requests in built HTML/CSS
        self.assertNotIn("https://", resp.text)
        self.assertNotIn("http://", resp.text)
        for css_file in dist_dir.glob("*.css"):
            css_text = css_file.read_text(encoding="utf-8")
            self.assertNotIn("https://", css_text)
            self.assertNotIn("http://", css_text)

    def test_artist_delimiters_artist_photo_rewrite_and_toast_settings(self):
        from app.services.catalog.db.core import split_metadata_values
        from app.services.config.settings import sanitize_ui_patch
        from app.services.party.gateway import rewrite_cover_url

        delims = ["&", ",", ";", "/", "+", "feat.", "ft."]
        self.assertEqual(
            split_metadata_values("Lady Gaga ft Elton John", delims, mode="artist"),
            ["Lady Gaga", "Elton John"],
        )
        self.assertEqual(
            split_metadata_values("Bruno Mars feat Cardi B", delims, mode="artist"),
            ["Bruno Mars", "Cardi B"],
        )
        self.assertEqual(
            split_metadata_values("Artist featuring Guest", delims, mode="artist"),
            ["Artist", "Guest"],
        )
        # Word-boundary & protected-name guards must stay intact
        self.assertEqual(split_metadata_values("Taylor Swift", delims, mode="artist"), ["Taylor Swift"])
        self.assertEqual(split_metadata_values("After", delims, mode="artist"), ["After"])
        self.assertEqual(split_metadata_values("Ben&Ben", delims, mode="artist"), ["Ben&Ben"])

        # Artist photo URL rewriting and invalid/missing photo rejection on LAN gateway
        photo_id = "a" * 64
        self.assertEqual(
            rewrite_cover_url(f"http://127.0.0.1:8004/api/artists/photo/{photo_id}?v=123", 384),
            f"/rapi/artist-photo/{photo_id}?w=384&v=123",
        )
        asyncio.run(party_hub.activate(8040, selected_ip="192.168.1.25"))
        client = TestClient(create_remote_app())
        headers = {"X-Party-Token": party_hub.token}
        self.assertEqual(client.get(f"/rapi/artist-photo/{photo_id}", headers=headers).status_code, 404)
        self.assertEqual(client.get("/rapi/artist-photo/bad-id", headers=headers).status_code, 404)

        with tempfile.TemporaryDirectory() as tmpdir:
            from PIL import Image

            fake_photo = Path(tmpdir) / f"{photo_id}.jpg"
            Image.new("RGB", (64, 64), (111, 211, 227)).save(fake_photo, format="JPEG")
            with patch("app.services.media.artist_info.artist_photo_path", return_value=fake_photo):
                ok_photo = client.get(f"/rapi/artist-photo/{photo_id}?w=256&v=1", headers=headers)
                self.assertEqual(ok_photo.status_code, 200)
                self.assertTrue(ok_photo.headers.get("content-type", "").startswith("image/"))

        cleaned = sanitize_ui_patch(
            {
                "toast_host_party": False,
                "toast_remote_playback": False,
                "toast_remote_queue": True,
                "toast_remote_mix": False,
                "toast_remote_party": True,
            }
        )
        self.assertEqual(
            cleaned,
            {
                "toast_host_party": False,
                "toast_remote_playback": False,
                "toast_remote_queue": True,
                "toast_remote_mix": False,
                "toast_remote_party": True,
            },
        )

    def test_recap_sync_scoring_telemetry_and_permissions(self):
        from app.main import app as host_app

        async def _setup():
            await party_hub.activate(8040)
            with patch("app.services.party.state.settings_service.update_ui_settings"):
                await party_hub.update_config(permission_preset="full")

        asyncio.run(_setup())
        host_client = TestClient(host_app)
        remote_client = TestClient(create_remote_app())
        headers = {"X-Party-Token": party_hub.token, "X-Party-Client-Id": "g-recap"}

        # Sync pitch guide & scoring telemetry via loopback now-playing endpoint.
        np_res = host_client.put(
            "/api/party-remote/now-playing",
            json={
                "pitch_guide_mode": "practice",
                "scoring_enabled": True,
                "scoring_difficulty": "studio",
            },
        )
        self.assertEqual(np_res.status_code, 200)
        self.assertEqual(party_hub.now_playing["pitch_guide_mode"], "practice")
        self.assertTrue(party_hub.now_playing["scoring_enabled"])
        self.assertEqual(party_hub.now_playing["scoring_difficulty"], "studio")

        # Push compact recap payload and verify cover_url rewriting in guest snapshot.
        recap_res = host_client.put(
            "/api/party-remote/recap",
            json={
                "recap": {
                    "id": "recap-xyz",
                    "song_key": "A::B::C",
                    "display_title": "Test Song",
                    "display_artist": "Test Artist",
                    "cover_url": "/media/A/B/C/cover.jpg?v=2",
                    "singer_id": "s1",
                    "singer_name": "Alex",
                    "singer_color": "#71cfa9",
                    "scorable": True,
                    "score": 93,
                    "rank": "S",
                    "rank_label": "Headliner",
                    "pitch_accuracy": 94.2,
                    "tone_stability": 91.5,
                    "timing_phrasing": 92.0,
                    "dynamics_range": 90.0,
                    "difficulty": "studio",
                    "is_new_best": True,
                    "best_score": 93,
                    "takeaway": "Trended ~18¢ flat on phrase notes (B3–D4)",
                    "has_next": True,
                    "auto_dismiss_sec": 9,
                }
            },
        )
        self.assertEqual(recap_res.status_code, 200)

        with patch("app.services.party.gateway.build_queue_snapshot", return_value={"karaoke_queue": []}):
            snap = remote_client.get("/rapi/session", headers=headers)
        self.assertEqual(snap.status_code, 200)
        body = snap.json()
        self.assertEqual(body["now_playing"]["pitch_guide_mode"], "practice")
        self.assertTrue(body["now_playing"]["scoring_enabled"])
        self.assertEqual(body["now_playing"]["scoring_difficulty"], "studio")
        self.assertIsNotNone(body["active_recap"])
        self.assertEqual(body["active_recap"]["score"], 93)
        self.assertEqual(body["active_recap"]["rank"], "S")
        self.assertTrue(body["active_recap"]["cover_url"].startswith("/rapi/cover/default/"))

        # Full preset permits pitch guide, scoring toggle, recap_dismiss, and recap_next.
        for action, payload in (
            ("pitch_guide_mode_set", {"mode": "dot"}),
            ("scoring_toggle", {}),
            ("recap_dismiss", {}),
            ("recap_next", {}),
            ("recap_pause_timer", {}),
        ):
            r = remote_client.post("/rapi/command", headers=headers, json={"action": action, "payload": payload})
            self.assertEqual(r.status_code, 202, f"Expected 202 for {action} in full preset")

        # Basic preset permits recap_next/recap_dismiss but blocks lyrics_controls actions.
        async def _set_preset(preset):
            with patch("app.services.party.state.settings_service.update_ui_settings"):
                await party_hub.update_config(permission_preset=preset)

        asyncio.run(_set_preset("basic"))
        self.assertEqual(
            remote_client.post("/rapi/command", headers=headers, json={"action": "recap_next"}).status_code,
            202,
        )
        self.assertEqual(
            remote_client.post("/rapi/command", headers=headers, json={"action": "recap_dismiss"}).status_code,
            202,
        )
        self.assertEqual(
            remote_client.post(
                "/rapi/command", headers=headers, json={"action": "pitch_guide_mode_set", "payload": {"mode": "off"}}
            ).status_code,
            403,
        )
        self.assertEqual(
            remote_client.post("/rapi/command", headers=headers, json={"action": "scoring_toggle"}).status_code,
            403,
        )

        # Queue-only blocks all four actions.
        asyncio.run(_set_preset("queue_only"))
        for action in ("recap_next", "recap_dismiss", "pitch_guide_mode_set", "scoring_toggle"):
            self.assertEqual(
                remote_client.post("/rapi/command", headers=headers, json={"action": action}).status_code,
                403,
            )

        # Clear recap cleanly.
        clear_res = host_client.put("/api/party-remote/recap", json={"recap": None})
        self.assertEqual(clear_res.status_code, 200)
        self.assertIsNone(party_hub.active_recap)


if __name__ == "__main__":
    unittest.main()
