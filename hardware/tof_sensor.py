"""VL53L4CX laser time-of-flight (ToF) distance sensor, read in the background.

Uses pdaderko's community ``vl53l4cx`` driver (CircuitPython_VL53L4CX, MIT),
which runs the sensor with VL53L1X long-distance settings and reaches roughly
3.6-4 m. It runs on the Pi through Adafruit Blinka. Download the single driver
file into hardware/ as described in docs/pi-setup.md.

The sensor is opened in the background thread and reopened after any failure,
so a missing or loose laser never stops the camera or the ultrasonic sensor,
and plugging it back in works without restarting the bridge.
"""
import logging
import threading
import time

LONG_MODE = 2
RETRY_SECONDS = 5.0


def open_vl53l4cx(timing_budget_ms):
    import board
    from vl53l4cx import VL53L4CX
    driver = VL53L4CX(board.I2C())
    driver.distance_mode = LONG_MODE
    driver.timing_budget = timing_budget_ms
    return driver


class TimeOfFlight:
    def __init__(self, max_distance=4.0, timing_budget_ms=200, driver=None, opener=None, retry_seconds=RETRY_SECONDS,
                 xshut_pin=None, xshut=None):
        """xshut_pin: BCM GPIO wired to the sensor's XSHUT. The sensor stays off
        while XSHUT is low, so the reader drives it high (and pulses it to reset
        the sensor) before every connection attempt. ``xshut`` lets tests pass a
        stand-in output with on() and off()."""
        self.max_distance = max_distance
        self._xshut_pin, self._xshut = xshut_pin, xshut
        self._lock = threading.Lock()
        self._latest = None  # (centimeters, monotonic time); 0 cm means no reliable target
        self._error = None
        self._stop = threading.Event()
        self._retry = retry_seconds
        self._open = (lambda: driver) if driver is not None else (opener or (lambda: open_vl53l4cx(timing_budget_ms)))
        self._sensor = None
        self._thread = threading.Thread(target=self._run, name="tof-reader", daemon=True)
        self._thread.start()

    def _fail(self, error):
        message = str(error) or type(error).__name__
        with self._lock:
            changed = message != self._error
            self._latest, self._error = None, message
        if changed:
            logging.warning("Laser (ToF) sensor unavailable, retrying every %.0f s: %s", self._retry, message)

    def _power_up(self):
        """Hold XSHUT low briefly, then high, so the sensor boots fresh."""
        if self._xshut is None and self._xshut_pin is not None:
            from gpiozero import DigitalOutputDevice
            self._xshut = DigitalOutputDevice(self._xshut_pin, initial_value=False)
        if self._xshut is not None:
            self._xshut.off()
            self._stop.wait(0.01)
            self._xshut.on()
            self._stop.wait(0.05)  # the sensor needs a few milliseconds to boot

    def _run(self):
        while not self._stop.is_set():
            if self._sensor is None:
                try:
                    self._power_up()
                    sensor = self._open()
                    sensor.start_ranging()
                    self._sensor = sensor
                    with self._lock:
                        recovered, self._error = self._error is not None, None
                    if recovered:
                        logging.info("Laser (ToF) sensor connected")
                except Exception as error:  # missing sensor, wiring, or driver problem
                    self._fail(error)
                    self._stop.wait(self._retry)
                    continue
            try:
                if self._sensor.data_ready:
                    centimeters = self._sensor.distance
                    # Status 0 is a good measurement; anything else (weak signal,
                    # out of bounds, wrapped phase) is treated as no target.
                    status = getattr(self._sensor, "range_status", 0)
                    self._sensor.clear_interrupt()
                    with self._lock:
                        self._latest = (centimeters if status == 0 else 0.0, time.monotonic())
                else:
                    self._stop.wait(0.005)
            except Exception as error:  # a loose wire mid-run: reopen the sensor
                self._fail(error)
                self._sensor = None
                self._stop.wait(min(self._retry, 1.0))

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
        self._thread.join(timeout=2)
        try:
            if self._sensor is not None:
                self._sensor.stop_ranging()
        except Exception:
            pass
        if self._xshut is not None:
            try:
                self._xshut.off()  # switch the sensor off with the bridge
                if self._xshut_pin is not None:
                    self._xshut.close()
            except Exception:
                pass
