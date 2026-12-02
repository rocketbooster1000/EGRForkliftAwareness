"""VL53L4CX laser time-of-flight (ToF) distance sensor, read in the background.

Uses pdaderko's community ``vl53l4cx`` driver (CircuitPython_VL53L4CX, MIT),
which runs the sensor with VL53L1X long-distance settings and reaches roughly
3.6-4 m. It runs on the Pi through Adafruit Blinka. Download the single driver
file into hardware/ as described in docs/pi-setup.md. Imports are delayed so
tests and machines without the sensor still work.
"""
import threading
import time

LONG_MODE = 2


class TimeOfFlight:
    def __init__(self, max_distance=4.0, timing_budget_ms=200, driver=None):
        self.max_distance = max_distance
        self._lock = threading.Lock()
        self._latest = None  # (centimeters, monotonic time); 0 cm means no reliable target
        self._error = None
        self._stop = threading.Event()
        if driver is None:
            import board
            from vl53l4cx import VL53L4CX
            driver = VL53L4CX(board.I2C())
            driver.distance_mode = LONG_MODE
            driver.timing_budget = timing_budget_ms
        self._sensor = driver
        self._sensor.start_ranging()
        self._thread = threading.Thread(target=self._run, name="tof-reader", daemon=True)
        self._thread.start()

    def _run(self):
        while not self._stop.is_set():
            try:
                if self._sensor.data_ready:
                    centimeters = self._sensor.distance
                    # Status 0 is a good measurement; anything else (weak signal,
                    # out of bounds, wrapped phase) is treated as no target.
                    status = getattr(self._sensor, "range_status", 0)
                    self._sensor.clear_interrupt()
                    with self._lock:
                        self._latest = (centimeters if status == 0 else 0.0, time.monotonic())
                        self._error = None
                else:
                    self._stop.wait(0.005)
            except (OSError, ValueError, RuntimeError) as error:
                # A loose wire or I2C glitch: report no reading and keep retrying.
                with self._lock:
                    self._latest, self._error = None, str(error)
                self._stop.wait(0.2)

    def distance_cm(self, max_age=1.0):
        """Newest reading in centimeters, 0 for no target, or None when there is no recent sample."""
        with self._lock:
            latest = self._latest
        if latest is None or time.monotonic() - latest[1] > max_age:
            return None
        return latest[0]

    @property
    def error(self):
        with self._lock:
            return self._error

    def close(self):
        self._stop.set()
        self._thread.join(timeout=1)
        try:
            self._sensor.stop_ranging()
        except Exception:
            pass
