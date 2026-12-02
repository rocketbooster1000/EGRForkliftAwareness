"""Hardware-free checks for the Pi bridge protocol and protected HTTP routes."""
import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path
from http.server import ThreadingHTTPServer
import time
from pi_bridge import StreamState, connection_key, distance_label, fuse, make_handler, measurement, parse_args, tof_reading, validate_pose
from tof_sensor import TimeOfFlight

FOOT = 0.3048


class FakeLaser:
    """Stands in for the vl53l4cx driver: a new sample whenever asked."""
    def __init__(self, centimeters, status=0):
        self.centimeters, self.range_status, self.ranging = centimeters, status, False
    def start_ranging(self): self.ranging = True
    def stop_ranging(self): self.ranging = False
    @property
    def data_ready(self): return self.ranging
    @property
    def distance(self): return self.centimeters
    def clear_interrupt(self): pass

KEY = "fixture-key-for-loopback-tests-only"
ORIGIN = "http://127.0.0.1:4318"


class BridgeTests(unittest.TestCase):
    def test_centimeters_convert_and_sensor_limit_is_not_a_precise_measurement(self):
        self.assertEqual(measurement("boom", 125, 4)["distance_m"], 1.25)
        self.assertEqual(measurement("boom", 0, 4)["distance_m"], 0)
        self.assertEqual(measurement("boom", 600, 4, scale=2)["distance_m"], 6)
        self.assertEqual(measurement("boom", 400, 4)["range_status"], "at_limit")
        self.assertIsNone(measurement("boom", 400, 4)["distance_m"])
        for invalid in (float("nan"), float("inf"), -1, "125", True, None):
            self.assertEqual(measurement("boom", invalid, 4)["range_status"], "invalid")

    def test_laser_reading_limits(self):
        self.assertEqual(tof_reading(150, 4.0), {"distance_m": 1.5, "range_status": "valid", "max_m": 4.0})
        self.assertEqual(tof_reading(0, 4.0)["range_status"], "at_limit")      # no reliable target
        self.assertEqual(tof_reading(400, 4.0)["range_status"], "at_limit")    # at the configured limit
        for invalid in (None, float("nan"), -5, "150", True):
            self.assertEqual(tof_reading(invalid, 4.0)["range_status"], "invalid")

    def test_agreeing_sensors_show_and_alert_on_the_average(self):
        packet = fuse(measurement("boom", 125, 4), tof_reading(121, 4.0), FOOT)
        self.assertAlmostEqual(packet["average_m"], 1.23)
        self.assertAlmostEqual(packet["distance_m"], 1.23)
        self.assertFalse(packet["mismatch"])
        self.assertEqual(packet["sources"]["ultrasonic"]["distance_m"], 1.25)
        self.assertEqual(packet["sources"]["tof"]["distance_m"], 1.21)
        self.assertEqual(packet["source"], "ultrasonic+tof")

    def test_disagreeing_sensors_warn_and_alert_on_the_closer_reading(self):
        packet = fuse(measurement("boom", 200, 4), tof_reading(60, 4.0), FOOT)
        self.assertTrue(packet["mismatch"])
        self.assertAlmostEqual(packet["average_m"], 1.3)
        self.assertAlmostEqual(packet["difference_m"], 1.4)
        self.assertAlmostEqual(packet["distance_m"], 0.6)  # never hide the nearer obstacle
        self.assertEqual(packet["range_status"], "valid")

    def test_one_sensor_out_of_range(self):
        # Obstacle beyond the laser's reach: ultrasonic alone, no warning.
        far = fuse(measurement("boom", 390, 5), tof_reading(0, 4.0), FOOT)
        self.assertAlmostEqual(far["average_m"], 3.9)
        self.assertFalse(far["mismatch"])
        # Laser sees 1 m but the ultrasonic hears nothing within its 4 m: warn.
        missed = fuse(measurement("boom", 400, 4), tof_reading(100, 4.0), FOOT)
        self.assertAlmostEqual(missed["distance_m"], 1.0)
        self.assertTrue(missed["mismatch"])
        # Laser unplugged: ultrasonic alone, no warning.
        unplugged = fuse(measurement("boom", 150, 4), tof_reading(None, 4.0), FOOT)
        self.assertAlmostEqual(unplugged["distance_m"], 1.5)
        self.assertFalse(unplugged["mismatch"])
        self.assertEqual(unplugged["sources"]["tof"]["range_status"], "invalid")
        # Neither sees anything: no exact distance is invented.
        empty = fuse(measurement("boom", 400, 4), tof_reading(0, 4.0), FOOT)
        self.assertIsNone(empty["distance_m"])
        self.assertEqual(empty["range_status"], "at_limit")

    def test_video_label_shows_both_sensors(self):
        label = distance_label(fuse(measurement("boom", 125, 4), tof_reading(121, 4.0), FOOT))
        self.assertIn("Avg 4.04 ft", label)
        self.assertIn("US 4.10 ft", label)
        self.assertIn("Laser 3.97 ft", label)
        self.assertIn("Laser out of range", distance_label(fuse(measurement("boom", 300, 4), tof_reading(0, 4.0), FOOT)))

    def test_laser_reader_with_a_fake_sensor(self):
        laser = FakeLaser(87.5)
        tof = TimeOfFlight(driver=laser)
        try:
            for _ in range(100):
                if tof.distance_cm() is not None:
                    break
                time.sleep(0.01)
            self.assertEqual(tof.distance_cm(), 87.5)
            laser.range_status = 4  # weak or invalid signal counts as no target
            time.sleep(0.05)
            self.assertEqual(tof.distance_cm(), 0.0)
        finally:
            tof.close()
        self.assertFalse(laser.ranging)

    def test_missing_laser_retries_without_stopping_anything(self):
        attempts = []
        laser = FakeLaser(120.0)
        def opener():
            attempts.append(1)
            if len(attempts) < 3:
                raise ValueError("No I2C device at address: 0x29")
            return laser
        tof = TimeOfFlight(opener=opener, retry_seconds=0.02)  # must not raise
        try:
            for _ in range(200):
                if tof.distance_cm() is not None:
                    break
                time.sleep(0.01)
            self.assertGreaterEqual(len(attempts), 3)
            self.assertEqual(tof.distance_cm(), 120.0)
            self.assertIsNone(tof.error)
        finally:
            tof.close()
        # While the laser is missing, the bridge still sends the ultrasonic reading.
        packet = fuse(measurement("boom", 150, 4), tof_reading(None, 4.0), FOOT)
        self.assertAlmostEqual(packet["distance_m"], 1.5)
        self.assertEqual(packet["range_status"], "valid")

    def test_xshut_is_driven_high_before_the_sensor_opens(self):
        events = []
        class FakePin:
            def on(self): events.append("high")
            def off(self): events.append("low")
        laser = FakeLaser(95.0)
        def opener():
            events.append("open")
            return laser
        tof = TimeOfFlight(opener=opener, xshut=FakePin())
        try:
            for _ in range(200):
                if tof.distance_cm() is not None:
                    break
                time.sleep(0.01)
            self.assertEqual(events[:3], ["low", "high", "open"])  # reset pulse, then connect
            self.assertEqual(tof.distance_cm(), 95.0)
        finally:
            tof.close()
        self.assertEqual(events[-1], "low")  # stopping the bridge switches the sensor off

    def test_laser_options(self):
        args = parse_args(["--tof"])
        self.assertTrue(args.tof)
        self.assertEqual(args.tof_max_distance, 4.0)
        self.assertEqual(args.mismatch_ft, 1.0)
        self.assertEqual(args.tof_xshut_pin, 27)
        self.assertEqual(parse_args(["--tof", "--tof-xshut-pin", "0"]).tof_xshut_pin, 0)  # XSHUT not wired
        for bad in (["--tof", "--light-pin", "3"],          # BCM 3 is the laser's I2C clock
                    ["--tof", "--light-pin", "27"],         # BCM 27 is the laser's XSHUT
                    ["--tof", "--tof-xshut-pin", "17"]):    # BCM 17 is the ultrasonic trigger
            with self.assertRaises(SystemExit):
                parse_args(bad)

    def test_pose_validation_and_local_only_default(self):
        self.assertEqual(parse_args([]).host, "127.0.0.1")
        self.assertEqual(validate_pose({"x_m": 1, "y_m": 2, "yaw_deg": 90})["yaw_deg"], 90)
        for pose in ({}, {"x_m": True, "y_m": 0, "yaw_deg": 0}, {"x_m": 0, "y_m": float("nan"), "yaw_deg": 0}):
            with self.assertRaises(ValueError):
                validate_pose(pose)

    def test_generated_key_is_reused(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "key.txt"
            key = connection_key(file)
            self.assertGreaterEqual(len(key), 24)
            self.assertEqual(key, connection_key(file))

    def test_snapshot_ages_instead_of_restamping_old_samples(self):
        state = StreamState()
        self.assertFalse(state.snapshot()["ready"])
        state.publish({**measurement("boom", 100, 4), "capture_age_ms": 25}, b"jpeg")
        sequence = state.snapshot()["sequence"]
        state.updated -= 4
        self.assertGreaterEqual(state.snapshot()["age_ms"], 4025)
        self.assertEqual(state.snapshot()["sequence"], sequence)

    def test_authenticated_routes_origins_and_video(self):
        state = StreamState()
        packet = {**measurement("boom", 125, 4), "capture_age_ms": 0,
                  "detections": {"people": [[1, 2, 30, 40]], "new_object": True}}
        state.publish(packet, b"\xff\xd8fixture-jpeg\xff\xd9")
        root = Path(__file__).resolve().parent.parent
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state, root, KEY, [ORIGIN]))
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        def request(path, headers=None, method="GET"):
            connection = http.client.HTTPConnection(*server.server_address, timeout=3)
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            return connection, response
        try:
            connection, response = request("/api/reading")
            self.assertEqual(response.status, 401)
            response.read(); connection.close()
            connection, response = request("/api/reading", {"Authorization": "Bearer " + KEY, "Origin": ORIGIN})
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader("Access-Control-Allow-Origin"), ORIGIN)
            self.assertEqual(json.loads(response.read())["distance_m"], 1.25)
            connection.close()
            connection, response = request("/api/reading", {"Authorization": "Bearer " + KEY, "Origin": "https://untrusted.example"})
            self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
            response.read(); connection.close()
            connection, response = request("/api/reading", {"Origin": ORIGIN}, "OPTIONS")
            self.assertEqual(response.status, 204)
            self.assertEqual(response.getheader("Access-Control-Allow-Headers"), "Authorization, Content-Type")
            response.read(); connection.close()
            connection, response = request("/video.mjpg?key=" + KEY)
            self.assertEqual(response.status, 200)
            self.assertIn("multipart/x-mixed-replace", response.getheader("Content-Type"))
            self.assertEqual(response.readline().strip(), b"--frame")
            connection.close()
            state.updated -= 4
            connection, response = request("/health", {"Authorization": "Bearer " + KEY})
            self.assertEqual(response.status, 503)
            response.read(); connection.close()
            connection, response = request("/pi.js")
            self.assertEqual(response.status, 200)
            response.read(); connection.close()
        finally:
            state.stop.set()
            with state.condition:
                state.condition.notify_all()
            server.shutdown(); server.server_close(); thread.join(3)


if __name__ == "__main__":
    unittest.main()

