// The trackpad's touches on a Flow window (macOS, MAC_NOTES 25): how many fingers are down and how far they moved, from
// AppKit's touch events. Three-finger movement reaches a page as wheels that look like two fingers, and the legacy
// 'swipe' comes only for a quick flick, once, at its end; with these nav moves the workspaces under the fingers.
// Built on the Mac by build-mac.sh; src/touch.js loads it in the main process.
//
//   start(cb, opts) cb({ win, n, dx, dy, s, w, t }) on the main thread for each touch event on a watched window that
//                  changes the count, or that moves three or more fingers: n fingers touching (resting ones not
//                  counted), dx dy their mean travel since the last event in trackpad points (x to the right, y up), s
//                  their spread (mean distance from their centre, in points; a pinch changes it, a swipe does not), w
//                  the trackpad's width in points, t the event's time in epoch ms. Once per process. With opts.trace, also
//                  cb({ win, trace: true, began, moved, stationary, ended, cancelled, resting, t }) for every gesture event
//                  on a watched window that carries touches: how many of its touches (any phase, any view) are in each
//                  phase, and how many of them rest. Counts only. The same cb gets the reports below, each marked by its
//                  own key (front, mission, gestures, zoom), t in epoch ms.
//   watch(handle)  a BrowserWindow's getNativeWindowHandle() (its content view): the view and those in it take trackpad
//                  touches. Again for the same window (after its page loads) takes in views added since. Returns its id.
//   unwatch(id)    the window is gone (it is only compared from then on, never used)
//   stop()         no more reports
// A touch event AppKit will not give the touches of is reported once as { n: -1 }.
//
// The trackpad itself, below AppKit (MultitouchSupport.framework, private, loaded with dlopen): after the screen locks,
// AppKit can go on sending this app gesture events whose touch sets stay empty for the rest of its run (owner, Nov 24:
// 1,298 of them with no touches after an unlock, while the trackpad's own frames held three and four fingers; a new
// monitor, the touch types set again, or turned off and on, never brought them back; only a new process did). Its
// frames are read all along. Once AppKit has sent DEAD_EVENTS gesture events in a row on a Flow window with no touches
// while the trackpad had two or more fingers on it, or none at all for SILENT_MS while two or more were on the trackpad
// over a Flow window and moving, the trackpad's frames become the touch reports (to the Flow window under the
// pointer, Flow being the active app), marked mt: true, until AppKit carries touches again, from the next touch on. Each switch is reported as
// { source: 'trackpad' | 'appkit', t }. With opts.trace, after each touch (every finger off the trackpad) over a Flow
// window, { compare: true, appkit, trackpad, t }: the most fingers each counted, to check one against the other.
//   source(mode)   'auto' (the default: AppKit, the trackpad once AppKit's touches are dead) or 'trackpad' (always the
//                  trackpad's frames); with no mode, only asks. Returns the source in use, 'appkit' or 'trackpad'. A Mac
//                  with no MultitouchSupport stays on AppKit.
//
// macOS's own gestures, for touch.js's hand-off (macOS's outside Flow and in Mission Control, Flow's in Flow):
//   front()        { bundle, pid, own } of the frontmost app (own: this process's bundle id). After start(), each change
//                  is reported as { front: true, bundle, pid, t }.
//   mission(on)    while on, every 100 ms off the main thread, whether the Dock shows Mission Control (a Dock window at
//                  layer 18 on screen; App Exposé and Launchpad are the Dock's too), reported as
//                  { mission: true, open, ms, t } for the first look and whenever that changes (ms: what reading the
//                  window list cost). Off stops looking.
//   trackpad(keys) the built-in trackpad's settings (com.apple.AppleMultitouchTrackpad, what activateSettings applies) for
//                  those keys, read fresh: { key: number | null }.
//   gestures(obj)  sets each { key: number }, in obj's order, on the HID event system (IOHIDSetCFTypeParameter, what
//                  activateSettings does with the settings it read), so WindowServer's gesture recognizer has it within
//                  tens of ms, and the stored settings stay as they are. After any asked for before, off the main
//                  thread; reported as
//                  { gestures: true, ok, failed, ms, t } (failed: the keys not taken, comma separated).
//   gesturesNow(obj) the same at once, after any still waiting: returns { ok, failed, ms }.
//   zoom(off)      the Accessibility zoom's three-finger double tap (com.apple.universalaccess
//                  closeViewTrackpadGestureZoomEnabled): off true turns it off when it is on and keeps that it was on;
//                  off false turns back on what was kept. Each change is written, then told to universalaccessd the way
//                  System Settings tells it (UniversalAccessDomainCloseViewSettingsDidChangeNotification), which starts
//                  or stops AXVisualSupportAgent's zoom gesture. In order with gestures; reported as
//                  { zoom: true, on, kept, ok, ms, t }: on what the setting is now (-1 not set), kept 1 while it is off
//                  because of Flow, ok 0 when macOS refused the write (that domain needs Full Disk Access).
//   zoomBackNow()  puts back what zoom(true) kept, at once, after anything still waiting: returns { restored, ok }.
//   zoomNow(on)    writes on and tells universalaccessd, at once: returns whether it was written (for the watchdog,
//                  another process).
//
// Without AppKit (FLOW_TOUCH_FAKE, the Linux test build) nothing watches the trackpad and _inject(win, n, dx, dy, w, t, s)
// sends a report through the same path, so the stream and its end at a quit can be tested on the VM;
// _injectTrace(win, began, moved, stationary, ended, cancelled, resting, t) sends a trace report when tracing.

#include <node_api.h>

#include <atomic>
#include <cmath>
#include <map>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#ifndef FLOW_TOUCH_FAKE
#import <AppKit/AppKit.h>
#include <dlfcn.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#import <IOKit/hidsystem/event_status_driver.h>

// Spaces (private CoreGraphics): an agent's Flow (FLOW_BACKGROUND) opens its windows on a desktop the owner is not
// looking at. macOS 26.6 moves only the calling process's own windows; another process's stay where they are.
extern "C" int CGSMainConnectionID(void);
extern "C" CFArrayRef CGSCopyManagedDisplaySpaces(int cid);
extern "C" CFArrayRef CGSCopySpacesForWindows(int cid, int mask, CFArrayRef windows);
extern "C" void CGSMoveWindowsToManagedSpace(int cid, CFArrayRef windows, uint64_t space);
#endif

namespace {

enum Kind { kTouch, kTrace, kFront, kMission, kGestures, kZoom, kSource, kCompare, kLeftOut };

struct Report {
  Kind kind;
  int32_t win;
  int32_t n;
  double dx;
  double dy;
  double s;
  double w;
  double h;           // touch: the trackpad's height in points
  double t;
  int32_t phases[6];  // began, moved, stationary, ended, cancelled, resting
  std::string text;   // front: the bundle id; gestures: the keys not taken
  double ms;
  int32_t a;          // front: pid; mission: open; gestures: how many were taken; zoom: on; touch: 1 from the
                      // trackpad's own frames; source: 1 the trackpad, 0 AppKit; compare: AppKit's most fingers
  int32_t b;          // zoom: kept; compare: the trackpad's most fingers
  int32_t c;          // zoom: ok
  int32_t shift;      // touch: Shift held
};

const char* const PHASES[6] = {"began", "moved", "stationary", "ended", "cancelled", "resting"};

napi_threadsafe_function tsfn = nullptr;
bool started = false;
bool tracing = false;
std::vector<std::pair<int32_t, void*>> watched;  // id, the window's content view
int32_t lastId = 0;

#ifndef FLOW_TOUCH_FAKE
id monitor = nil;
/* Scroll events held back while a two-finger swipe between pages is under way (holdScroll), as Chrome's history swiper
   keeps them from the page once its swipe is tracking, and until the next gesture begins: the page under the arrow
   neither scrolls nor rubber-bands. A held stretch ends at the next gesture's start (phase may-begin or began), at any
   scroll that is not a trackpad gesture (a mouse wheel), or HOLD_SCROLL_MS after the page last asked for it, so a page
   that went away mid-swipe can never leave scrolling stopped. */
id scrollMonitor = nil;
bool holdingScroll = false;
double holdScrollUntil = 0;
constexpr double HOLD_SCROLL_MS = 3000;

id frontObserver = nil;
NSMutableArray* wakeObservers = [NSMutableArray array];
double lastEmitAt = 0;   // when the last touch report went out (epoch ms)
NSMutableDictionary* lastAt = nil;  // touch identity -> its normalizedPosition at the last event
bool refused = false;
int32_t lastN = 0;
double lastS = 0;

/* The trackpad's own frames (see the top): which source the reports come from, and what decides it. */
constexpr int32_t DEAD_EVENTS = 30;  // AppKit gesture events in a row with no touches, fingers on the trackpad: AppKit is dead
constexpr double REST_Y = 0.18;      // a finger that came down below this (part of the pad's height) and has not moved
constexpr double REST_MM = 2.0;      // this far rests (a thumb), as AppKit's resting touches; once it moves it counts
bool appkitDead = false;             // main thread: the trackpad's frames are the source
bool forceTrackpad = false;          // main thread: source('trackpad')
int32_t emptyRun = 0;                // main thread: AppKit gesture events in a row as above
constexpr double SILENT_MS = 500;    // two or more fingers on the pad over a Flow window and no AppKit gesture event at all
                                     // this long, the fingers having moved MOVE_PT since AppKit last spoke: AppKit is dead
                                     // too. Only two or more: AppKit sends no touches for one finger moving the pointer,
                                     // which set this off 238 times in a day (Nov 24-25), each switch back a false lift.
                                     // And only once they moved: for fingers resting still AppKit's events come as much
                                     // as 900 ms apart (four still fingers set it off 13 times in 7 minutes, Nov 25)
constexpr double MOVE_PT = 2;        // how far a finger gets from where it was when AppKit last spoke before AppKit is
                                     // taken to have missed a move. The owner's real touches, Nov 25 (11.5 minutes, 15
                                     // silences of 500 ms or more): resting fingers got at most 0.21 pt from it, while a
                                     // finger moved 0.25 pt from one frame to the next; a real swipe goes 10 pt or more
double appkitEventAt = 0;            // main thread: AppKit's last gesture event on a Flow window (epoch ms)
double mtMultiAt = 0;                // main thread: when two or more fingers last came down on the trackpad, 0 while fewer
double mtAway = 0;                   // main thread: the farthest a finger is from its place in mtRef, in points
std::map<int32_t, std::pair<float, float>> mtLast;   // main thread: each contact's place in the last frame
std::map<int32_t, std::pair<float, float>> mtRef;    // main thread: each contact's place when AppKit last spoke, or when
                                                     // two or more came down, or when it came down after that
bool appkitBack = false;             // main thread: AppKit carried touches again while the trackpad was the source; it
                                     // becomes the source again once every finger is off (never in the middle of a touch)
int32_t mtWin = 0;                   // main thread: the window the trackpad's frames last reported to
int32_t cmpAppKit = 0, cmpTrackpad = 0;  // main thread: the most fingers each source counted in this touch
struct MTRest { double x0, y0; bool active; };
std::map<int32_t, MTRest> mtRest;    // main thread: the trackpad's contacts: where each came down, whether it moved
#endif

napi_value Undefined(napi_env env) {
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}

void SetNumber(napi_env env, napi_value obj, const char* key, double value) {
  napi_value v;
  napi_create_double(env, value, &v);
  napi_set_named_property(env, obj, key, v);
}

void SetString(napi_env env, napi_value obj, const char* key, const std::string& value) {
  napi_value v;
  napi_create_string_utf8(env, value.c_str(), value.size(), &v);
  napi_set_named_property(env, obj, key, v);
}

void SetBool(napi_env env, napi_value obj, const char* key, bool value) {
  napi_value v;
  napi_get_boolean(env, value, &v);
  napi_set_named_property(env, obj, key, v);
}

// On the JS thread. env is null when the environment is going away: the report is only freed.
void CallJs(napi_env env, napi_value cb, void*, void* data) {
  Report* r = static_cast<Report*>(data);
  if (env != nullptr && cb != nullptr) {
    napi_value obj;
    napi_create_object(env, &obj);
    SetNumber(env, obj, "t", r->t);
    switch (r->kind) {
      case kTouch:
        SetNumber(env, obj, "win", r->win);
        SetNumber(env, obj, "n", r->n);
        SetNumber(env, obj, "dx", r->dx);
        SetNumber(env, obj, "dy", r->dy);
        SetNumber(env, obj, "s", r->s);
        SetNumber(env, obj, "w", r->w);
        SetNumber(env, obj, "h", r->h);
        SetBool(env, obj, "shift", r->shift != 0);
        if (r->a == 1) SetBool(env, obj, "mt", true);
        break;
      case kSource:
        SetString(env, obj, "source", r->a == 1 ? "trackpad" : "appkit");
        break;
      case kLeftOut:
        SetBool(env, obj, "leftOut", true);
        SetNumber(env, obj, "ms", r->ms);
        SetNumber(env, obj, "pt", r->dx);
        break;
      case kCompare:
        SetBool(env, obj, "compare", true);
        SetNumber(env, obj, "appkit", r->a);
        SetNumber(env, obj, "trackpad", r->b);
        break;
      case kTrace:
        SetNumber(env, obj, "win", r->win);
        SetBool(env, obj, "trace", true);
        for (int i = 0; i < 6; i++) SetNumber(env, obj, PHASES[i], r->phases[i]);
        break;
      case kFront:
        SetBool(env, obj, "front", true);
        SetString(env, obj, "bundle", r->text);
        SetNumber(env, obj, "pid", r->a);
        break;
      case kMission:
        SetBool(env, obj, "mission", true);
        SetNumber(env, obj, "open", r->a);
        SetNumber(env, obj, "ms", r->ms);
        break;
      case kGestures:
        SetBool(env, obj, "gestures", true);
        SetNumber(env, obj, "ok", r->a);
        SetString(env, obj, "failed", r->text);
        SetNumber(env, obj, "ms", r->ms);
        break;
      case kZoom:
        SetBool(env, obj, "zoom", true);
        SetNumber(env, obj, "on", r->a);
        SetNumber(env, obj, "kept", r->b);
        SetNumber(env, obj, "ok", r->c);
        SetNumber(env, obj, "ms", r->ms);
        break;
    }
    napi_call_function(env, Undefined(env), cb, 1, &obj, nullptr);
  }
  delete r;
}

void Finalized(napi_env, void*, void*) { tsfn = nullptr; }

#ifdef FLOW_TOUCH_TRACKTEST
std::vector<Report>* capture = nullptr;  // _track: the reports, instead of the callback
#endif
void Send(Report* r) {
#ifdef FLOW_TOUCH_TRACKTEST
  if (capture != nullptr) {
    capture->push_back(*r);
    delete r;
    return;
  }
#endif
  if (tsfn == nullptr || napi_call_threadsafe_function(tsfn, r, napi_tsfn_nonblocking) != napi_ok) delete r;
}

Report* NewReport(Kind kind, double t) {
  Report* r = new Report{};
  r->kind = kind;
  r->t = t;
  return r;
}

void Emit(int32_t win, int32_t n, double dx, double dy, double s, double w, double t, int32_t shift = 0, double h = 0, int32_t mt = 0) {
  Report* r = NewReport(kTouch, t);
  r->shift = shift;
  r->a = mt;
  r->win = win;
  r->n = n;
  r->dx = dx;
  r->dy = dy;
  r->s = s;
  r->w = w;
  r->h = h;
  Send(r);
}

void EmitTrace(int32_t win, const int32_t phases[6], double t) {
  if (!tracing) return;
  Report* r = NewReport(kTrace, t);
  r->win = win;
  for (int i = 0; i < 6; i++) r->phases[i] = phases[i];
  Send(r);
}

#ifndef FLOW_TOUCH_FAKE
#ifdef FLOW_TOUCH_TRACKTEST
double testNow = -1;   // _takeover: the test's clock
int32_t testWin = 0;   // _takeover: the Flow window under the pointer, Flow active
double NowMs() { return testNow >= 0 ? testNow : [[NSDate date] timeIntervalSince1970] * 1000.0; }
#else
double NowMs() { return [[NSDate date] timeIntervalSince1970] * 1000.0; }
#endif

NSEvent* OnScroll(NSEvent* e) {
  if (!holdingScroll) return e;
  NSEventPhase ph = e.phase, mph = e.momentumPhase;
  if ((ph == NSEventPhaseNone && mph == NSEventPhaseNone) || ph == NSEventPhaseMayBegin || ph == NSEventPhaseBegan || NowMs() > holdScrollUntil) {
    holdingScroll = false;
    return e;
  }
  return nil;
}

int32_t IdOf(NSWindow* window) {
  if (window == nil) return 0;
  void* view = (__bridge void*)window.contentView;
  for (const auto& p : watched)
    if (p.second == view) return p.first;
  return 0;
}

/* Coming back to Flow's full-screen space (from Mission Control, whose spaces bar is at the top, or another space), macOS
   slid its menu bar and Flow's title bar down over the workspace names until the pointer moved (owner, Nov 26 00:5x).
   The menu bar must still come down when the pointer goes to the top on purpose (01:2x). So for BAR_HOLD_MS after Flow
   comes back, and after that until the pointer is off the top edge, the menu bar and Dock are hidden; then they show at
   the top and bottom again as macOS always does in full screen. */
constexpr double BAR_HOLD_MS = 1000;
dispatch_source_t barTimer = nullptr;  // main thread
double barHeldAt = 0;
bool barsHeld = false;

bool FlowFullScreen() {
  NSWindow* w = NSApp.keyWindow ?: NSApp.mainWindow;
  return NSApp.isActive && w != nil && (w.styleMask & NSWindowStyleMaskFullScreen) && IdOf(w) != 0;
}

bool SetBars(bool hide) {
  NSApplicationPresentationOptions o = NSApp.presentationOptions;
  NSApplicationPresentationOptions want = hide
      ? ((o & ~(NSApplicationPresentationAutoHideMenuBar | NSApplicationPresentationAutoHideDock)) | NSApplicationPresentationHideMenuBar | NSApplicationPresentationHideDock)
      : ((o & ~(NSApplicationPresentationHideMenuBar | NSApplicationPresentationHideDock)) | NSApplicationPresentationAutoHideMenuBar | NSApplicationPresentationAutoHideDock);
  if (want == o) return true;
  @try {
    NSApp.presentationOptions = want;
  } @catch (NSException* e) {
    fprintf(stderr, "[flow] full screen: macOS would not %s the menu bar: %s\n", hide ? "hold back" : "give back", e.reason.UTF8String);
    return false;
  }
  return true;
}

void ReleaseBars(const char* why) {
  if (barTimer != nullptr) {
    dispatch_source_cancel(barTimer);
    barTimer = nullptr;
  }
  if (!barsHeld) return;
  barsHeld = false;
  if (SetBars(false)) fprintf(stderr, "[flow] full screen: menu bar back at the top (%s)\n", why);
}

void HoldBars() {
  if (!FlowFullScreen()) return;
  if (!SetBars(true)) return;
  barsHeld = true;
  barHeldAt = NowMs();
  fprintf(stderr, "[flow] full screen: menu bar held back as Flow came back\n");
  if (barTimer != nullptr) return;
  barTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  dispatch_source_set_timer(barTimer, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC), 100 * NSEC_PER_MSEC, 20 * NSEC_PER_MSEC);
  dispatch_source_set_event_handler(barTimer, ^{
    if (!FlowFullScreen()) {
      ReleaseBars("Flow left full screen or the front");
      return;
    }
    if (NowMs() - barHeldAt < BAR_HOLD_MS) return;
    // the pointer still at the very top would bring the menu bar down at once: wait until it leaves the edge
    NSPoint p = [NSEvent mouseLocation];
    for (NSScreen* sc in NSScreen.screens)
      if (NSPointInRect(p, sc.frame) && p.y >= NSMaxY(sc.frame) - 3) return;
    ReleaseBars("the pointer left the top");
  });
  dispatch_resume(barTimer);
}

void AllowTouches(NSView* view) {
  view.allowedTouchTypes |= NSTouchTypeMaskIndirect;
  for (NSView* sub in view.subviews) AllowTouches(sub);
}

// the event's time (seconds since the Mac started) on the epoch clock
double EpochMs(NSEvent* event) {
  return ([[NSDate date] timeIntervalSince1970] - ([[NSProcessInfo processInfo] systemUptime] - event.timestamp)) * 1000.0;
}

void Trace(int32_t win, NSEvent* event) {
  int32_t phases[6] = {0, 0, 0, 0, 0, 0};
  NSSet<NSTouch*>* all = [event touchesMatchingPhase:NSTouchPhaseAny inView:nil];
  if (all.count == 0) return;
  for (NSTouch* touch in all) {
    NSTouchPhase p = touch.phase;
    if (p & NSTouchPhaseBegan) phases[0]++;
    else if (p & NSTouchPhaseMoved) phases[1]++;
    else if (p & NSTouchPhaseStationary) phases[2]++;
    else if (p & NSTouchPhaseEnded) phases[3]++;
    else if (p & NSTouchPhaseCancelled) phases[4]++;
    if (touch.isResting) phases[5]++;
  }
  EmitTrace(win, phases, EpochMs(event));
}

/* One step of the fingers on window win, from either source: touches (a key that stays the same for a finger while it
   is down, and its position in parts of the trackpad, y up), the trackpad's size in points. Reports a change of count;
   two fingers also when they move (a swipe between pages follows them, as Chrome's does), and every 250 ms while they
   rest, so a still hand is not taken as lifted; three or more also when their spread changes. */
struct Contact {
  id key;
  NSPoint p;
};
/* A touch of three or more is the fingers down before it started: before they had moved JOIN_PT together, or within
   JOIN_MS of the third landing. A contact that lands after that (the side of the hand, a palm, a finger grazing the pad)
   is no part of it, as no part of a gesture macOS has begun: it is left out of the count, the travel and the spread
   until it lifts, past the end of the touch too, and reported once ({ leftOut, ms, pt }: how long after the third
   finger, after how far). Owner, Nov 24: 49 touches counted a fourth finger seconds into a three-finger move (median
   2.6 s), which made them four-finger touches: 12 switched workspace, 4 gave macOS Mission Control, the rest stopped
   the board. Every four-finger touch of the owner's that day had its fourth finger down within 250 ms of the third,
   before the board moved, so none of those changes. */
constexpr double JOIN_PT = 8, JOIN_MS = 400;
/* The trackpad's own frames hold a contact that lands low on the pad as resting until it moves (mtRest; a thumb, as
   AppKit's resting touches), so a thumb down with the fingers of a quick four-finger flick counted only once it had moved
   2 mm, after the others had gone 8 pt, and was left out (owner's flicks, Nov 25: 3 of 41). A contact down before the
   touch started (resting or not) joins when it starts to count within JOIN_MS of the third finger; one that lands after
   it started never does. */
NSMutableSet* downEarly = nil;   // the trackpad's contacts down before this touch started, resting ones too
NSMutableSet* members = nil;   // the keys of this touch's fingers
NSMutableSet* leftOut = nil;   // contacts left out, until they lift
bool joinClosed = false;       // the touch has started: no contact joins it any more
double thirdAt = 0;            // when the touch's third finger came down (in the source's t)
double groupTravel = 0;        // how far its fingers have moved together since then, in points (all along, for the report)

void Track(int32_t win, const std::vector<Contact>& all, double w, double h, double t, int32_t shift, int32_t mt,
           NSSet* down = nil) {
  if (members == nil) members = [NSMutableSet set];
  if (leftOut == nil) leftOut = [NSMutableSet set];
  if (downEarly == nil) downEarly = [NSMutableSet set];
  if (down != nil && !joinClosed) [downEarly unionSet:down];
  NSMutableSet* present = [NSMutableSet set];
  for (const Contact& c : all) [present addObject:c.key];
  [leftOut intersectSet:present];
  std::vector<Contact> touches;
  for (const Contact& c : all) {
    if ([leftOut containsObject:c.key]) continue;
    if (joinClosed && ![members containsObject:c.key] && !([downEarly containsObject:c.key] && t - thirdAt < JOIN_MS)) {
      [leftOut addObject:c.key];
      Report* r = NewReport(kLeftOut, t);
      r->ms = t - thirdAt;
      r->dx = groupTravel;
      Send(r);
      continue;
    }
    [members addObject:c.key];
    touches.push_back(c);
  }
  NSMutableDictionary* now = [NSMutableDictionary dictionary];
  int32_t n = 0, moved = 0;
  double sx = 0, sy = 0;
  std::vector<NSPoint> at;  // where each touch is, in trackpad points
  for (const Contact& c : touches) {
    n++;
    at.push_back(NSMakePoint(c.p.x * w, c.p.y * h));
    now[c.key] = [NSValue valueWithPoint:c.p];
    NSValue* was = lastAt[c.key];
    if (was != nil) {
      NSPoint q = was.pointValue;
      sx += (c.p.x - q.x) * w;
      sy += (c.p.y - q.y) * h;
      moved++;
    }
  }
  lastAt = now;
  double dx = moved ? sx / moved : 0, dy = moved ? sy / moved : 0;
  double cx = 0, cy = 0, s = 0;
  for (const NSPoint& q : at) { cx += q.x; cy += q.y; }
  if (n) { cx /= n; cy /= n; }
  for (const NSPoint& q : at) s += std::hypot(q.x - cx, q.y - cy);
  if (n) s /= n;
  if (n == 0) {
    [members removeAllObjects];
    [downEarly removeAllObjects];
    joinClosed = false;
    thirdAt = 0;
    groupTravel = 0;
  } else {
    if (n >= 3 && thirdAt == 0) thirdAt = t;
    if (thirdAt > 0) {
      groupTravel += std::hypot(dx, dy);
      if (groupTravel >= JOIN_PT || t - thirdAt >= JOIN_MS) joinClosed = true;
    }
  }
  bool still = dx == 0 && dy == 0;
  if (n == lastN && (n < 2 || (still && (n < 3 ? t - lastEmitAt < 250 : s == lastS)))) return;
  lastN = n;
  lastS = s;
  lastEmitAt = t;
  Emit(win, n, dx, dy, s, w, t, shift, h, mt);
}

void ResetTrack() {
  lastAt = [NSMutableDictionary dictionary];
  lastN = 0;
  lastS = 0;
  // a new source names its contacts its own way
  members = [NSMutableSet set];
  leftOut = [NSMutableSet set];
  downEarly = [NSMutableSet set];
  joinClosed = false;
  thirdAt = 0;
  groupTravel = 0;
}

void SendSource(bool trackpad) {
  Report* r = NewReport(kSource, NowMs());
  r->a = trackpad ? 1 : 0;
  Send(r);
}

/* ---------- the trackpad below AppKit (MultitouchSupport) ---------- */
struct MTPoint { float x, y; };
struct MTVector { MTPoint pos, vel; };
struct MTFinger {  // one contact in a frame, as MultitouchSupport lays it out (read on this Mac, Nov 24: positions 0 to 1,
                   // y up as AppKit's, ids stable while a finger is down, states 1 to 7)
  int32_t frame;
  double timestamp;
  int32_t identifier, state, fingerID, handID;
  MTVector normalized;
  float size;
  int32_t zero1;
  float angle, majorAxis, minorAxis;
  MTVector mm;
  int32_t zero2[2];
  float density;
};
typedef void* MTDeviceRef;
typedef int (*MTContactCallback)(MTDeviceRef, MTFinger*, int, double, int);
CFArrayRef (*mtCreateList)(void) = nullptr;
void (*mtRegister)(MTDeviceRef, MTContactCallback) = nullptr;
void (*mtUnregister)(MTDeviceRef, MTContactCallback) = nullptr;
void (*mtStart)(MTDeviceRef, int) = nullptr;
void (*mtStop)(MTDeviceRef) = nullptr;
int (*mtDims)(MTDeviceRef, int*, int*) = nullptr;
bool mtLoaded = false, mtMissing = false;
CFArrayRef mtList = nullptr;
constexpr int MT_MAX = 8;
std::atomic<MTDeviceRef> mtDevs[MT_MAX];
std::atomic<double> mtW[MT_MAX], mtH[MT_MAX];   // the device's size in points
std::atomic<int32_t> mtDevFingers[MT_MAX];      // fingers on each device in its latest frame
std::atomic<double> mtFingersAt{0};             // when the latest frame with a finger came (epoch ms)
constexpr int MT_MAKE = 3, MT_TOUCHING = 4;     // MakeTouch, Touching (BreakTouch, 5, is a lift, as AppKit's ended)
// The trackpad labels each contact: 1 to 5 the thumb to the little finger; 6 and 7 a palm or the side of the hand, 12 a
// contact at the far edge. AppKit never gives the others as touches. Owner's pad, Nov 25 (565 contacts in 16 minutes):
// label 7 was 110 contacts from their first frame, twice a finger's size, landing at the pad's left or right edge; a
// label 12 contact at the far edge made a three-finger touch count four.
inline bool IsFinger(int32_t label) { return label >= 1 && label <= 5; }

int32_t MTFingers() {
  int32_t n = 0;
  for (int i = 0; i < MT_MAX; i++) n += mtDevFingers[i].load();
  return n;
}

struct MTContact {
  int32_t id;
  float x, y;
};
void OnMTFrame(int dev, std::vector<MTContact> contacts, double w, double h, double t);

// On MultitouchSupport's thread, for every frame of every device.
int MTFrame(MTDeviceRef d, MTFinger* f, int count, double, int) {
  int dev = 0;
  while (dev < MT_MAX && mtDevs[dev].load() != d) dev++;
  if (dev == MT_MAX) return 0;
  std::vector<MTContact> contacts;
  for (int i = 0; i < count; i++)
    if ((f[i].state == MT_MAKE || f[i].state == MT_TOUCHING) && IsFinger(f[i].fingerID)) contacts.push_back({f[i].identifier, f[i].normalized.pos.x, f[i].normalized.pos.y});
  double t = NowMs();
  mtDevFingers[dev].store((int32_t)contacts.size());
  if (!contacts.empty()) mtFingersAt.store(t);
  double w = mtW[dev].load(), h = mtH[dev].load();
  dispatch_async(dispatch_get_main_queue(), ^{ OnMTFrame(dev, contacts, w, h, t); });
  return 0;
}

void MTStop() {
  for (int i = 0; i < MT_MAX; i++) {
    MTDeviceRef d = mtDevs[i].exchange(nullptr);
    mtDevFingers[i].store(0);
    if (d == nullptr) continue;
    if (mtUnregister) mtUnregister(d, MTFrame);
    if (mtStop) mtStop(d);
  }
  if (mtList != nullptr) CFRelease(mtList);
  mtList = nullptr;
  mtRest.clear();
}

/* Starts reading every multitouch device (again after a sleep or a lock, when its devices can be new). */
void MTStart() {
  if (!mtLoaded && !mtMissing) {
    void* lib = dlopen("/System/Library/PrivateFrameworks/MultitouchSupport.framework/MultitouchSupport", RTLD_NOW);
    if (lib != nullptr) {
      mtCreateList = (CFArrayRef(*)(void))dlsym(lib, "MTDeviceCreateList");
      mtRegister = (void (*)(MTDeviceRef, MTContactCallback))dlsym(lib, "MTRegisterContactFrameCallback");
      mtUnregister = (void (*)(MTDeviceRef, MTContactCallback))dlsym(lib, "MTUnregisterContactFrameCallback");
      mtStart = (void (*)(MTDeviceRef, int))dlsym(lib, "MTDeviceStart");
      mtStop = (void (*)(MTDeviceRef))dlsym(lib, "MTDeviceStop");
      mtDims = (int (*)(MTDeviceRef, int*, int*))dlsym(lib, "MTDeviceGetSensorSurfaceDimensions");
    }
    mtLoaded = mtCreateList && mtRegister && mtStart;
    mtMissing = !mtLoaded;
  }
  if (!mtLoaded) return;
  MTStop();
  mtList = mtCreateList();
  if (mtList == nullptr) return;
  CFIndex count = std::min<CFIndex>(CFArrayGetCount(mtList), MT_MAX);
  for (CFIndex i = 0; i < count; i++) {
    MTDeviceRef d = (MTDeviceRef)CFArrayGetValueAtIndex(mtList, i);
    int w = 0, h = 0;
    if (mtDims) mtDims(d, &w, &h);
    // hundredths of a millimetre, in points as AppKit's deviceSize
    mtW[i].store(w / 100.0 / 25.4 * 72.0);
    mtH[i].store(h / 100.0 / 25.4 * 72.0);
    mtDevs[i].store(d);
    mtRegister(d, MTFrame);
    mtStart(d, 0);
  }
}

void UseTrackpad();
void UseAppKit();

// On the main thread: one frame of the trackpad's own, after MTFrame.
void OnMTFrame(int, std::vector<MTContact> contacts, double w, double h, double t) {
  // a finger that came down low on the pad and has not moved rests (a thumb), as AppKit's resting touches
  std::map<int32_t, MTRest> seen;
  std::vector<Contact> touches;
  for (const MTContact& c : contacts) {
    auto it = mtRest.find(c.id);
    MTRest r = it != mtRest.end() ? it->second : MTRest{c.x, c.y, c.y >= REST_Y};
    if (!r.active && std::hypot((c.x - r.x0) * w, (c.y - r.y0) * h) * 25.4 / 72.0 > REST_MM) r.active = true;
    seen[c.id] = r;
    if (r.active) touches.push_back({@(c.id), NSMakePoint(c.x, c.y)});
  }
  mtRest = seen;
  int32_t n = (int32_t)touches.size();
  std::map<int32_t, std::pair<float, float>> nowAt;
  for (const MTContact& c : contacts) nowAt[c.id] = {c.x, c.y};
  mtLast = nowAt;
  if (tracing) {
    if (n > cmpTrackpad) cmpTrackpad = n;
    if (MTFingers() == 0 && (cmpTrackpad > 0 || cmpAppKit > 0)) {
      Report* r = NewReport(kCompare, t);
      r->a = cmpAppKit;
      r->b = cmpTrackpad;
      Send(r);
      cmpAppKit = 0;
      cmpTrackpad = 0;
    }
  }
  if (n < 2) mtMultiAt = 0;
  else if (mtMultiAt == 0) {
    mtMultiAt = t;
    mtRef = nowAt;
  }
  std::map<int32_t, std::pair<float, float>> ref;
  mtAway = 0;
  for (const auto& [id, at] : nowAt) {
    auto it = mtRef.find(id);
    const std::pair<float, float> r = it != mtRef.end() ? it->second : at;
    ref[id] = r;
    mtAway = std::max(mtAway, std::hypot((at.first - r.first) * w, (at.second - r.second) * h));
  }
  mtRef = ref;
  // back to AppKit once every finger is off, the lift of the touch told first (UseAppKit)
  if (appkitDead && appkitBack && MTFingers() == 0) {
    UseAppKit();
    return;
  }
  if (!appkitDead && n < 2) return;
  // the Flow window under the pointer, Flow being the active app; on none the fingers are not Flow's
  int32_t win = 0;
#ifdef FLOW_TOUCH_TRACKTEST
  if (testNow >= 0) win = testWin;
  else
#endif
  if (NSApp.isActive) {
    NSInteger num = [NSWindow windowNumberAtPoint:[NSEvent mouseLocation] belowWindowWithWindowNumber:0];
    win = IdOf([NSApp windowWithWindowNumber:num]);
  }
  // AppKit dead without a word: fingers over a Flow window, no gesture event on it since they came down, and a move it
  // did not report
  if (!appkitDead && win != 0 && mtMultiAt > 0 && mtAway >= MOVE_PT && t - mtMultiAt >= SILENT_MS && t - std::max(appkitEventAt, mtMultiAt) >= SILENT_MS) UseTrackpad();
  if (!appkitDead) return;
  if (win != mtWin && mtWin != 0 && lastN > 0) {
    Emit(mtWin, 0, 0, 0, 0, w, t, 0, h, 1);
    ResetTrack();
  }
  mtWin = win;
  if (win == 0) return;
  NSMutableSet* down = [NSMutableSet set];
  for (const MTContact& c : contacts) [down addObject:@(c.id)];
  Track(win, touches, w, h, t, ([NSEvent modifierFlags] & NSEventModifierFlagShift) ? 1 : 0, 1, down);
}

void UseTrackpad() {
  appkitBack = false;
  if (appkitDead || !mtLoaded) return;
  appkitDead = true;
  ResetTrack();
  mtWin = 0;
  SendSource(true);
}

void UseAppKit() {
  appkitBack = false;
  if (!appkitDead || forceTrackpad) return;
  if (mtWin != 0 && lastN > 0) Emit(mtWin, 0, 0, 0, 0, 0, NowMs(), 0, 0, 1);
  appkitDead = false;
  emptyRun = 0;
  ResetTrack();
  mtWin = 0;
  SendSource(false);
}

/* One AppKit gesture event on Flow window win: any, how many touches it carries in any phase; list, its touching ones
   that do not rest. */
void OnAppKit(int32_t win, NSUInteger any, const std::vector<Contact>& list, double w, double h, double t, int32_t shift) {
  appkitEventAt = NowMs();
  mtRef = mtLast;
  // AppKit's touches are alive while its gesture events carry any (it takes over again from the next touch); dead after
  // DEAD_EVENTS in a row with none while the trackpad has two or more fingers on it
  if (any > 0) {
    emptyRun = 0;
    if (appkitDead) appkitBack = true;
  } else if (MTFingers() < 2) {
    emptyRun = 0;
  } else if (!appkitDead && NowMs() - mtFingersAt.load() < 150 && ++emptyRun >= DEAD_EVENTS) {
    UseTrackpad();
  }
  if (appkitDead) return;
  // only while the trackpad has fingers: AppKit's events trail its frames by a few ms, and one after the lift would
  // start a comparison of its own
  if (tracing && MTFingers() > 0 && (int32_t)list.size() > cmpAppKit) cmpAppKit = (int32_t)list.size();
  Track(win, list, w, h, t, shift, 0);
}

void OnTouches(NSEvent* event) {
  int32_t win = IdOf(event.window);
  if (win == 0) return;
  if (tracing) Trace(win, event);
  NSUInteger any = [event touchesMatchingPhase:NSTouchPhaseAny inView:nil].count;
  std::vector<Contact> list;
  double w = 0, h = 0;
  if (!appkitDead) {
    NSSet<NSTouch*>* touches = [event touchesMatchingPhase:NSTouchPhaseTouching inView:event.window.contentView];
    for (NSTouch* touch in touches) {
      if (touch.type != NSTouchTypeIndirect || touch.isResting) continue;
      w = touch.deviceSize.width;
      h = touch.deviceSize.height;
      list.push_back({touch.identity, touch.normalizedPosition});
    }
  }
  OnAppKit(win, any, list, w, h, EpochMs(event), (event.modifierFlags & NSEventModifierFlagShift) ? 1 : 0);
}

/* Re-attaches the gesture monitor and every watched window's touch types. After the screen locks or the Mac sleeps,
   AppKit can stop delivering gesture events to a local monitor (owner, Nov 9: no touch reached Flow for 25 minutes
   after the login window showed, until Flow restarted). */
void Reattach() {
  if (!started) return;
  if (monitor != nil) [NSEvent removeMonitor:monitor];
  if (scrollMonitor != nil) [NSEvent removeMonitor:scrollMonitor];
  holdingScroll = false;
  scrollMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel handler:^NSEvent*(NSEvent* e) { return OnScroll(e); }];
  monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskGesture
                                                 handler:^NSEvent*(NSEvent* event) {
                                                   @try {
                                                     OnTouches(event);
                                                   } @catch (NSException* e) {
                                                     (void)e;
                                                     if (!refused) Emit(0, -1, 0, 0, 0, 0, 0);
                                                     refused = true;
                                                   }
                                                   return event;
                                                 }];
  for (const auto& p : watched) {
    NSView* v = (__bridge NSView*)p.second;
    if (v != nil) AllowTouches(v);
  }
  // the trackpad's devices can be new after a sleep or a lock
  MTStart();
  emptyRun = 0;
  ResetTrack();
}

/* ---------- macOS's own gestures ---------- */

// Every change to macOS's gesture settings goes through this one queue, so they land in the order they were asked for.
dispatch_queue_t SettingsQueue() {
  static dispatch_queue_t q = dispatch_queue_create("so.flow.touch.settings", DISPATCH_QUEUE_SERIAL);
  return q;
}

struct Taken {
  int32_t ok = 0;
  std::string failed;
  double ms = 0;
};

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
NXEventHandle eventStatus = 0;  // only on SettingsQueue

// On SettingsQueue. Each set takes 5 to 10 ms (Nov 9), so they go in the order given.
Taken SetGestures(NSArray<NSArray*>* settings) {
  Taken out;
  double t0 = NowMs();
  if (eventStatus == 0) eventStatus = NXOpenEventStatus();
  for (NSArray* pair in settings) {
    NSString* key = pair[0];
    kern_return_t r = eventStatus ? IOHIDSetCFTypeParameter(eventStatus, (__bridge CFStringRef)key, (__bridge CFTypeRef)pair[1]) : KERN_FAILURE;
    if (r == KERN_SUCCESS) {
      out.ok++;
    } else {
      if (!out.failed.empty()) out.failed += ",";
      out.failed += key.UTF8String;
    }
  }
  out.ms = NowMs() - t0;
  return out;
}
#pragma clang diagnostic pop

CFStringRef const kAccess = CFSTR("com.apple.universalaccess");
CFStringRef const kZoomKey = CFSTR("closeViewTrackpadGestureZoomEnabled");
int32_t keptZoom = 0;  // only on SettingsQueue: 1 while the zoom gesture is off because of zoom(true)

// -1 not set, else 0 or 1
int32_t ZoomSetting() {
  CFPreferencesAppSynchronize(kAccess);
  CFPropertyListRef v = CFPreferencesCopyAppValue(kZoomKey, kAccess);
  int32_t out = -1;
  if (v != nullptr && CFGetTypeID(v) == CFBooleanGetTypeID()) {
    out = CFBooleanGetValue((CFBooleanRef)v) ? 1 : 0;
  } else if (v != nullptr && CFGetTypeID(v) == CFNumberGetTypeID()) {
    int n = 0;
    CFNumberGetValue((CFNumberRef)v, kCFNumberIntType, &n);
    out = n ? 1 : 0;
  }
  if (v != nullptr) CFRelease(v);
  return out;
}

// Writes the setting and tells universalaccessd, which refreshes AXVisualSupportAgent: off is seen from the setting
// alone, on only after the notification (Nov 9). false when macOS refused the write.
bool WriteZoom(bool on) {
  CFPreferencesSetAppValue(kZoomKey, on ? kCFBooleanTrue : kCFBooleanFalse, kAccess);
  if (!CFPreferencesAppSynchronize(kAccess)) return false;
  [[NSDistributedNotificationCenter defaultCenter] postNotificationName:@"UniversalAccessDomainCloseViewSettingsDidChangeNotification"
                                                                 object:nil
                                                               userInfo:nil
                                                     deliverImmediately:YES];
  return true;
}

/* Mission Control: the Dock has a window at layer 18 on screen for as long as it shows, and none otherwise (Nov 9). */
dispatch_source_t missionTimer = nullptr;  // only on the main thread
dispatch_queue_t MissionQueue() {
  static dispatch_queue_t q = dispatch_queue_create("so.flow.touch.mission", DISPATCH_QUEUE_SERIAL);
  return q;
}
pid_t dockPid = 0;        // only on MissionQueue
int32_t missionOpen = -1;  // only on MissionQueue; -1 until the first look after mission(true), which is always reported

pid_t FindDock() {
  NSArray<NSRunningApplication*>* apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.dock"];
  return apps.count ? apps.firstObject.processIdentifier : 0;
}

// On MissionQueue.
void LookForMission() {
  double t0 = NowMs();
  CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID);
  if (list == nullptr) return;
  if (dockPid == 0) dockPid = FindDock();
  bool dockSeen = false;
  int32_t open = 0;
  for (NSDictionary* w in (__bridge NSArray*)list) {
    if ([w[(__bridge NSString*)kCGWindowOwnerPID] intValue] != dockPid) continue;
    dockSeen = true;
    if ([w[(__bridge NSString*)kCGWindowLayer] intValue] == 18) open = 1;
  }
  CFRelease(list);
  // the Dock was started again (its wallpaper window is always on screen): its windows have a new owner
  if (!dockSeen) dockPid = FindDock();
  if (open == missionOpen) return;
  missionOpen = open;
  Report* r = NewReport(kMission, NowMs());
  r->a = open;
  r->ms = r->t - t0;
  Send(r);
}

void StopMission() {
  if (missionTimer == nullptr) return;
  dispatch_source_cancel(missionTimer);
  missionTimer = nullptr;
}

// [[key, value]] in the object's own order
NSArray<NSArray*>* SettingsArg(napi_env env, napi_value v) {
  napi_valuetype type = napi_undefined;
  napi_typeof(env, v, &type);
  if (type != napi_object) return nil;
  napi_value names;
  if (napi_get_property_names(env, v, &names) != napi_ok) return nil;
  uint32_t count = 0;
  napi_get_array_length(env, names, &count);
  NSMutableArray* out = [NSMutableArray array];
  for (uint32_t i = 0; i < count; i++) {
    napi_value name, value;
    napi_get_element(env, names, i, &name);
    char key[128];
    size_t len = 0;
    if (napi_get_value_string_utf8(env, name, key, sizeof(key), &len) != napi_ok) return nil;
    napi_get_property(env, v, name, &value);
    double d = 0;
    if (napi_get_value_double(env, value, &d) != napi_ok) return nil;
    [out addObject:@[ [NSString stringWithUTF8String:key], @((int)d) ]];
  }
  return out;
}
#endif

void StopWatching() {
#ifndef FLOW_TOUCH_FAKE
  if (monitor != nil) [NSEvent removeMonitor:monitor];
  monitor = nil;
  if (scrollMonitor != nil) [NSEvent removeMonitor:scrollMonitor];
  scrollMonitor = nil;
  holdingScroll = false;
  if (frontObserver != nil) [[[NSWorkspace sharedWorkspace] notificationCenter] removeObserver:frontObserver];
  frontObserver = nil;
  for (id o in wakeObservers) {
    [[[NSWorkspace sharedWorkspace] notificationCenter] removeObserver:o];
    [[NSDistributedNotificationCenter defaultCenter] removeObserver:o];
    [[NSNotificationCenter defaultCenter] removeObserver:o];
  }
  [wakeObservers removeAllObjects];
  ReleaseBars("Flow stopped");
  StopMission();
  MTStop();
  lastAt = nil;
#endif
}

// The environment is going away (a quit): Node has already finalized the threadsafe function, so it is not released.
void Cleanup(void*) {
  StopWatching();
  tsfn = nullptr;
}

napi_value Start(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_valuetype type = napi_undefined;
  if (argc >= 1) napi_typeof(env, argv[0], &type);
  if (type != napi_function) {
    napi_throw_type_error(env, nullptr, "start(cb): cb must be a function");
    return nullptr;
  }
  if (started) {
    napi_throw_error(env, nullptr, "start(cb): already started");
    return nullptr;
  }
  napi_value name;
  napi_create_string_utf8(env, "flow-touch", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, Finalized, nullptr, CallJs, &tsfn) != napi_ok) {
    napi_throw_error(env, nullptr, "start(cb): could not make the threadsafe function");
    return nullptr;
  }
  napi_unref_threadsafe_function(env, tsfn);
  started = true;
  napi_valuetype optsType = napi_undefined;
  if (argc == 2) napi_typeof(env, argv[1], &optsType);
  if (optsType == napi_object) {
    napi_value v;
    bool on = false;
    if (napi_get_named_property(env, argv[1], "trace", &v) == napi_ok) napi_get_value_bool(env, v, &on);
    tracing = on;
  }
#ifndef FLOW_TOUCH_FAKE
  lastAt = [NSMutableDictionary dictionary];
  lastN = 0;
  lastS = 0;
  monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskGesture
                                                 handler:^NSEvent*(NSEvent* event) {
                                                   @try {
                                                     OnTouches(event);
                                                   } @catch (NSException* e) {
                                                     (void)e;
                                                     if (!refused) Emit(0, -1, 0, 0, 0, 0, 0);
                                                     refused = true;
                                                   }
                                                   return event;
                                                 }];
  if (monitor == nil) {
    napi_throw_error(env, nullptr, "start(cb): AppKit gave no event monitor");
    return nullptr;
  }
  scrollMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel handler:^NSEvent*(NSEvent* e) { return OnScroll(e); }];
  MTStart();
  NSNotificationCenter* wsCenter = [[NSWorkspace sharedWorkspace] notificationCenter];
  for (NSNotificationName name in @[ NSWorkspaceDidWakeNotification, NSWorkspaceScreensDidWakeNotification,
                                     NSWorkspaceSessionDidBecomeActiveNotification ]) {
    [wakeObservers addObject:[wsCenter addObserverForName:name object:nil queue:[NSOperationQueue mainQueue]
                                               usingBlock:^(NSNotification*) { Reattach(); }]];
  }
  [wakeObservers addObject:[[NSDistributedNotificationCenter defaultCenter] addObserverForName:@"com.apple.screenIsUnlocked"
                                                                                       object:nil
                                                                                        queue:[NSOperationQueue mainQueue]
                                                                                   usingBlock:^(NSNotification*) { Reattach(); }]];
  // back in Flow's full-screen space (from Mission Control, another space or another app): the menu bar held back a moment
  [wakeObservers addObject:[wsCenter addObserverForName:NSWorkspaceActiveSpaceDidChangeNotification object:nil queue:[NSOperationQueue mainQueue]
                                             usingBlock:^(NSNotification*) { HoldBars(); }]];
  [wakeObservers addObject:[[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidBecomeActiveNotification object:nil
                                                                              queue:[NSOperationQueue mainQueue]
                                                                         usingBlock:^(NSNotification*) { HoldBars(); }]];
  [wakeObservers addObject:[[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidResignActiveNotification object:nil
                                                                              queue:[NSOperationQueue mainQueue]
                                                                         usingBlock:^(NSNotification*) { ReleaseBars("Flow left the front"); }]];
  frontObserver = [[[NSWorkspace sharedWorkspace] notificationCenter]
      addObserverForName:NSWorkspaceDidActivateApplicationNotification
                  object:nil
                   queue:[NSOperationQueue mainQueue]
              usingBlock:^(NSNotification* note) {
                NSRunningApplication* front = note.userInfo[NSWorkspaceApplicationKey];
                Report* r = NewReport(kFront, NowMs());
                r->text = front.bundleIdentifier.UTF8String ?: "";
                r->a = front.processIdentifier;
                Send(r);
              }];
#endif
  return Undefined(env);
}

napi_value Stop(napi_env env, napi_callback_info) {
  StopWatching();
  if (tsfn != nullptr) {
    napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
    tsfn = nullptr;
  }
  return Undefined(env);
}

napi_value Watch(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool isBuffer = false;
  if (argc == 1) napi_is_buffer(env, argv[0], &isBuffer);
  void* data = nullptr;
  size_t length = 0;
  if (isBuffer) napi_get_buffer_info(env, argv[0], &data, &length);
#ifdef FLOW_TOUCH_FAKE
  const size_t handleSize = length == 4 ? 4 : sizeof(void*);  // an X11 window id on the VM
#else
  const size_t handleSize = sizeof(void*);
#endif
  if (!isBuffer || length != handleSize) {
    napi_throw_type_error(env, nullptr, "watch(handle): handle must be a window's getNativeWindowHandle()");
    return nullptr;
  }
  void* view = nullptr;
  memcpy(&view, data, handleSize);
#ifndef FLOW_TOUCH_FAKE
  NSView* v = (__bridge NSView*)view;
  if (v == nil || ![v isKindOfClass:[NSView class]]) {
    napi_throw_type_error(env, nullptr, "watch(handle): the handle is not a view");
    return nullptr;
  }
  AllowTouches(v);
#endif
  int32_t id = 0;
  for (const auto& p : watched)
    if (p.second == view) id = p.first;
  if (id == 0) {
    id = ++lastId;
    watched.emplace_back(id, view);
  }
  napi_value out;
  napi_create_int32(env, id, &out);
  return out;
}

napi_value Unwatch(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int32_t id = 0;
  if (argc != 1 || napi_get_value_int32(env, argv[0], &id) != napi_ok) {
    napi_throw_type_error(env, nullptr, "unwatch(id): id must be a number");
    return nullptr;
  }
  for (auto it = watched.begin(); it != watched.end(); ++it) {
    if (it->first == id) {
      watched.erase(it);
      break;
    }
  }
  return Undefined(env);
}

#ifndef FLOW_TOUCH_FAKE
napi_value Front(napi_env env, napi_callback_info) {
  NSRunningApplication* front = [[NSWorkspace sharedWorkspace] frontmostApplication];
  napi_value out;
  napi_create_object(env, &out);
  SetString(env, out, "bundle", front.bundleIdentifier.UTF8String ?: "");
  SetNumber(env, out, "pid", front ? front.processIdentifier : 0);
  SetString(env, out, "own", NSBundle.mainBundle.bundleIdentifier.UTF8String ?: "");
  return out;
}

// [{ display, current, spaces: [{ id, type }] }]: each display's Spaces, type 0 a desktop and 4 a full-screen app.
napi_value Spaces(napi_env env, napi_callback_info) {
  napi_value out;
  napi_create_array(env, &out);
  CFArrayRef copied = CGSCopyManagedDisplaySpaces(CGSMainConnectionID());
  if (copied == nullptr) return out;
  NSArray* displays = CFBridgingRelease(copied);
  uint32_t i = 0;
  for (NSDictionary* d in displays) {
    napi_value display, list;
    napi_create_object(env, &display);
    NSString* ident = d[@"Display Identifier"];
    SetString(env, display, "display", ident.UTF8String ?: "");
    NSNumber* current = d[@"Current Space"][@"ManagedSpaceID"];
    SetNumber(env, display, "current", current ? current.doubleValue : 0);
    napi_create_array(env, &list);
    uint32_t j = 0;
    for (NSDictionary* space in d[@"Spaces"]) {
      napi_value one;
      napi_create_object(env, &one);
      SetNumber(env, one, "id", [space[@"ManagedSpaceID"] doubleValue]);
      SetNumber(env, one, "type", [space[@"type"] doubleValue]);
      napi_set_element(env, list, j++, one);
    }
    napi_set_named_property(env, display, "spaces", list);
    napi_set_element(env, out, i++, display);
  }
  return out;
}

// moveToSpace(windowId, spaceId): moves one of this process's windows (its CGWindowID) to a Space; returns the Spaces the
// window is on afterwards.
napi_value MoveToSpace(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  double window = 0, space = 0;
  if (argc != 2 || napi_get_value_double(env, argv[0], &window) != napi_ok || napi_get_value_double(env, argv[1], &space) != napi_ok
      || window < 1 || space < 1) {
    napi_throw_type_error(env, nullptr, "moveToSpace(windowId, spaceId): both must be positive numbers");
    return nullptr;
  }
  int cid = CGSMainConnectionID();
  NSArray* windows = @[@(static_cast<uint32_t>(window))];
  CGSMoveWindowsToManagedSpace(cid, (__bridge CFArrayRef)windows, static_cast<uint64_t>(space));
  napi_value out;
  napi_create_array(env, &out);
  CFArrayRef copied = CGSCopySpacesForWindows(cid, 7, (__bridge CFArrayRef)windows);
  if (copied == nullptr) return out;
  NSArray* now = CFBridgingRelease(copied);
  uint32_t i = 0;
  for (NSNumber* n in now) {
    napi_value v;
    napi_create_double(env, n.doubleValue, &v);
    napi_set_element(env, out, i++, v);
  }
  return out;
}

napi_value Mission(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool on = false;
  if (argc != 1 || napi_get_value_bool(env, argv[0], &on) != napi_ok) {
    napi_throw_type_error(env, nullptr, "mission(on): on must be a boolean");
    return nullptr;
  }
  if (!on) {
    StopMission();
    return Undefined(env);
  }
  if (missionTimer != nullptr) return Undefined(env);
  dispatch_async(MissionQueue(), ^{ missionOpen = -1; });
  missionTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, MissionQueue());
  dispatch_source_set_timer(missionTimer, dispatch_time(DISPATCH_TIME_NOW, 0), 100 * NSEC_PER_MSEC, 10 * NSEC_PER_MSEC);
  dispatch_source_set_event_handler(missionTimer, ^{
    @autoreleasepool {
      LookForMission();
    }
  });
  dispatch_resume(missionTimer);
  return Undefined(env);
}

napi_value Trackpad(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool isArray = false;
  if (argc == 1) napi_is_array(env, argv[0], &isArray);
  if (!isArray) {
    napi_throw_type_error(env, nullptr, "trackpad(keys): keys must be an array of strings");
    return nullptr;
  }
  CFStringRef domain = CFSTR("com.apple.AppleMultitouchTrackpad");
  CFPreferencesAppSynchronize(domain);
  uint32_t count = 0;
  napi_get_array_length(env, argv[0], &count);
  napi_value out;
  napi_create_object(env, &out);
  for (uint32_t i = 0; i < count; i++) {
    napi_value k;
    napi_get_element(env, argv[0], i, &k);
    char key[128];
    size_t len = 0;
    if (napi_get_value_string_utf8(env, k, key, sizeof(key), &len) != napi_ok) {
      napi_throw_type_error(env, nullptr, "trackpad(keys): keys must be an array of strings");
      return nullptr;
    }
    CFStringRef name = CFStringCreateWithCString(kCFAllocatorDefault, key, kCFStringEncodingUTF8);
    CFPropertyListRef v = CFPreferencesCopyAppValue(name, domain);
    CFRelease(name);
    napi_value value;
    int n = 0;
    if (v != nullptr && CFGetTypeID(v) == CFNumberGetTypeID() && CFNumberGetValue((CFNumberRef)v, kCFNumberIntType, &n)) {
      napi_create_int32(env, n, &value);
    } else if (v != nullptr && CFGetTypeID(v) == CFBooleanGetTypeID()) {
      napi_create_int32(env, CFBooleanGetValue((CFBooleanRef)v) ? 1 : 0, &value);
    } else {
      napi_get_null(env, &value);
    }
    if (v != nullptr) CFRelease(v);
    napi_set_named_property(env, out, key, value);
  }
  return out;
}

napi_value Gestures(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  NSArray* settings = argc == 1 ? SettingsArg(env, argv[0]) : nil;
  if (settings == nil) {
    napi_throw_type_error(env, nullptr, "gestures(settings): settings must be { key: number }");
    return nullptr;
  }
  dispatch_async(SettingsQueue(), ^{
    @autoreleasepool {
      Taken taken = SetGestures(settings);
      Report* r = NewReport(kGestures, NowMs());
      r->a = taken.ok;
      r->text = taken.failed;
      r->ms = taken.ms;
      Send(r);
    }
  });
  return Undefined(env);
}

napi_value GesturesNow(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  NSArray* settings = argc == 1 ? SettingsArg(env, argv[0]) : nil;
  if (settings == nil) {
    napi_throw_type_error(env, nullptr, "gesturesNow(settings): settings must be { key: number }");
    return nullptr;
  }
  __block Taken taken;
  dispatch_sync(SettingsQueue(), ^{
    @autoreleasepool {
      taken = SetGestures(settings);
    }
  });
  napi_value out;
  napi_create_object(env, &out);
  SetNumber(env, out, "ok", taken.ok);
  SetString(env, out, "failed", taken.failed);
  SetNumber(env, out, "ms", taken.ms);
  return out;
}

// holdScroll(on): scroll events held back from Flow's windows while a swipe between pages is under way (OnScroll).
napi_value HoldScroll(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool on = false;
  if (argc >= 1) napi_get_value_bool(env, argv[0], &on);
#ifndef FLOW_TOUCH_FAKE
  holdingScroll = on;
  holdScrollUntil = on ? NowMs() + HOLD_SCROLL_MS : 0;
#endif
  return Undefined(env);
}

#ifdef FLOW_TOUCH_TRACKTEST
// Test only: _track(frames, w, h): frames [{ t, c: [[id, x, y], ...] }] through Track, from a fresh state; returns the
// reports it made: { n, dx, dy, s } and { leftOut, ms, pt }.
napi_value TrackTest(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  double w = 0, h = 0;
  napi_get_value_double(env, argv[1], &w);
  napi_get_value_double(env, argv[2], &h);
  ResetTrack();
  lastEmitAt = 0;
  std::vector<Report> got;
  capture = &got;
  uint32_t nf = 0;
  napi_get_array_length(env, argv[0], &nf);
  for (uint32_t i = 0; i < nf; i++) {
    napi_value f, tv, cv;
    napi_get_element(env, argv[0], i, &f);
    napi_get_named_property(env, f, "t", &tv);
    napi_get_named_property(env, f, "c", &cv);
    double t = 0;
    napi_get_value_double(env, tv, &t);
    uint32_t nc = 0;
    napi_get_array_length(env, cv, &nc);
    std::vector<Contact> cs;
    for (uint32_t k = 0; k < nc; k++) {
      napi_value c, e;
      napi_get_element(env, cv, k, &c);
      double v[3] = {0, 0, 0};
      for (uint32_t j = 0; j < 3; j++) {
        napi_get_element(env, c, j, &e);
        napi_get_value_double(env, e, &v[j]);
      }
      cs.push_back({@((int)v[0]), NSMakePoint(v[1], v[2])});
    }
    Track(1, cs, w, h, t, 0, 0);
  }
  capture = nullptr;
  napi_value out;
  napi_create_array_with_length(env, got.size(), &out);
  for (size_t i = 0; i < got.size(); i++) {
    napi_value o;
    napi_create_object(env, &o);
    if (got[i].kind == kLeftOut) {
      SetBool(env, o, "leftOut", true);
      SetNumber(env, o, "ms", got[i].ms);
      SetNumber(env, o, "pt", got[i].dx);
    } else {
      SetNumber(env, o, "n", got[i].n);
      SetNumber(env, o, "dx", got[i].dx);
      SetNumber(env, o, "dy", got[i].dy);
      SetNumber(env, o, "s", got[i].s);
    }
    SetNumber(env, o, "t", got[i].t);
    napi_set_element(env, out, i, o);
  }
  return out;
}
// Test only: _takeover(steps, w, h): from a fresh state, steps in order, each { t, mt: [[id, x, y], ...] } (a trackpad
// frame, the window under the pointer being Flow's window 1 unless win: 0) or { t, appkit: any, c: [[id, x, y], ...] }
// (an AppKit gesture event on window 1 carrying any touches, c the touching ones) or { t, trackpad: true } (the trackpad's
// frames become the source, as after AppKit dies). A contact may carry the trackpad's label as a 4th element. Returns the
// reports: { n, mt } and { source }.
napi_value TakeoverTest(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  double w = 0, h = 0;
  napi_get_value_double(env, argv[1], &w);
  napi_get_value_double(env, argv[2], &h);
  ResetTrack();
  lastEmitAt = 0;
  appkitDead = false;
  appkitBack = false;
  forceTrackpad = false;
  emptyRun = 0;
  mtMultiAt = 0;
  mtAway = 0;
  mtLast.clear();
  mtRef.clear();
  appkitEventAt = 0;
  mtWin = 0;
  mtRest.clear();
  mtLoaded = true;
  for (int i = 0; i < MT_MAX; i++) mtDevFingers[i].store(0);
  std::vector<Report> got;
  capture = &got;
  auto num = [&](napi_value o, const char* k, double d) {
    napi_value v;
    bool has = false;
    napi_has_named_property(env, o, k, &has);
    if (!has) return d;
    napi_get_named_property(env, o, k, &v);
    double x = d;
    napi_get_value_double(env, v, &x);
    return x;
  };
  auto contacts = [&](napi_value o, const char* k) {
    std::vector<std::vector<double>> out;
    bool has = false;
    napi_has_named_property(env, o, k, &has);
    if (!has) return out;
    napi_value a;
    napi_get_named_property(env, o, k, &a);
    uint32_t n = 0;
    napi_get_array_length(env, a, &n);
    for (uint32_t i = 0; i < n; i++) {
      napi_value c, e;
      napi_get_element(env, a, i, &c);
      uint32_t len = 0;
      napi_get_array_length(env, c, &len);
      std::vector<double> v(std::max<uint32_t>(3, std::min<uint32_t>(len, 4)), 0);
      for (uint32_t j = 0; j < v.size() && j < len; j++) {
        napi_get_element(env, c, j, &e);
        napi_get_value_double(env, e, &v[j]);
      }
      out.push_back(v);
    }
    return out;
  };
  uint32_t ns = 0;
  napi_get_array_length(env, argv[0], &ns);
  for (uint32_t i = 0; i < ns; i++) {
    napi_value st;
    napi_get_element(env, argv[0], i, &st);
    double t = num(st, "t", 0);
    testNow = t;
    bool isMt = false, force = false;
    napi_has_named_property(env, st, "mt", &isMt);
    napi_has_named_property(env, st, "trackpad", &force);
    if (force) {
      UseTrackpad();
    } else if (isMt) {
      testWin = (int32_t)num(st, "win", 1);
      auto cs = contacts(st, "mt");
      std::vector<MTContact> mc;
      for (auto& v : cs)
        if (v.size() < 4 || IsFinger((int32_t)v[3])) mc.push_back({(int32_t)v[0], (float)v[1], (float)v[2]});
      mtDevFingers[0].store((int32_t)mc.size());
      if (!mc.empty()) mtFingersAt.store(t);
      OnMTFrame(0, mc, w, h, t);
    } else {
      auto cs = contacts(st, "c");
      std::vector<Contact> list;
      for (auto& v : cs) list.push_back({@((int)v[0] + 1000), NSMakePoint(v[1], v[2])});
      OnAppKit(1, (NSUInteger)num(st, "appkit", 0), list, w, h, t, 0);
    }
  }
  testNow = -1;
  capture = nullptr;
  napi_value out;
  napi_create_array_with_length(env, got.size(), &out);
  for (size_t i = 0; i < got.size(); i++) {
    napi_value o;
    napi_create_object(env, &o);
    if (got[i].kind == kSource) SetString(env, o, "source", got[i].a == 1 ? "trackpad" : "appkit");
    else if (got[i].kind == kTouch) {
      SetNumber(env, o, "n", got[i].n);
      SetBool(env, o, "mt", got[i].a == 1);
    } else SetString(env, o, "other", "report");
    SetNumber(env, o, "t", got[i].t);
    napi_set_element(env, out, i, o);
  }
  return out;
}
#endif

// source(mode): 'auto' or 'trackpad' (see the top); returns the source in use
napi_value SourceJs(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  char mode[16] = {0};
  size_t len = 0;
  if (argc == 1 && napi_get_value_string_utf8(env, argv[0], mode, sizeof(mode), &len) == napi_ok) {
#ifndef FLOW_TOUCH_FAKE
    if (strcmp(mode, "trackpad") == 0) {
      forceTrackpad = true;
      UseTrackpad();
    } else if (strcmp(mode, "auto") == 0) {
      forceTrackpad = false;
      emptyRun = 0;
      UseAppKit();
    } else {
      napi_throw_type_error(env, nullptr, "source(mode): mode must be 'auto' or 'trackpad'");
      return nullptr;
    }
#endif
  }
  napi_value out;
#ifndef FLOW_TOUCH_FAKE
  const char* now = appkitDead ? "trackpad" : "appkit";
#else
  const char* now = "appkit";
#endif
  napi_create_string_utf8(env, now, NAPI_AUTO_LENGTH, &out);
  return out;
}

napi_value ReattachJs(napi_env env, napi_callback_info) {
#ifndef FLOW_TOUCH_FAKE
  Reattach();
#endif
  return Undefined(env);
}

napi_value Zoom(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool off = false;
  if (argc != 1 || napi_get_value_bool(env, argv[0], &off) != napi_ok) {
    napi_throw_type_error(env, nullptr, "zoom(off): off must be a boolean");
    return nullptr;
  }
  dispatch_async(SettingsQueue(), ^{
    @autoreleasepool {
      double t0 = NowMs();
      int32_t ok = 1;
      int32_t now = ZoomSetting();
      if (off && now == 1) {
        if (WriteZoom(false)) {
          keptZoom = 1;
          now = 0;
        } else {
          ok = 0;
        }
      } else if (!off && keptZoom == 1) {
        // still Flow's off, unless it was changed elsewhere since: then that stays
        if (now == 0) {
          if (WriteZoom(true)) now = 1;
          else ok = 0;
        }
        if (ok) keptZoom = 0;
      }
      Report* r = NewReport(kZoom, NowMs());
      r->a = now;
      r->b = keptZoom;
      r->c = ok;
      r->ms = r->t - t0;
      Send(r);
    }
  });
  return Undefined(env);
}

napi_value ZoomBackNow(napi_env env, napi_callback_info) {
  __block bool restored = false, ok = true;
  dispatch_sync(SettingsQueue(), ^{
    @autoreleasepool {
      if (keptZoom != 1) return;
      if (ZoomSetting() == 0) {
        ok = WriteZoom(true);
        restored = ok;
      }
      if (ok) keptZoom = 0;
    }
  });
  napi_value out;
  napi_create_object(env, &out);
  SetBool(env, out, "restored", restored);
  SetBool(env, out, "ok", ok);
  return out;
}

napi_value ZoomNow(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  bool on = false;
  if (argc != 1 || napi_get_value_bool(env, argv[0], &on) != napi_ok) {
    napi_throw_type_error(env, nullptr, "zoomNow(on): on must be a boolean");
    return nullptr;
  }
  __block bool ok = false;
  dispatch_sync(SettingsQueue(), ^{
    @autoreleasepool {
      ok = WriteZoom(on);
    }
  });
  napi_value out;
  napi_get_boolean(env, ok, &out);
  return out;
}
#endif

#ifdef FLOW_TOUCH_FAKE
napi_value InjectTrace(napi_env env, napi_callback_info info) {
  size_t argc = 8;
  napi_value argv[8];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  double v[8] = {0, 0, 0, 0, 0, 0, 0, 0};
  for (size_t i = 0; i < argc && i < 8; i++) napi_get_value_double(env, argv[i], &v[i]);
  int32_t phases[6];
  for (int i = 0; i < 6; i++) phases[i] = static_cast<int32_t>(v[i + 1]);
  EmitTrace(static_cast<int32_t>(v[0]), phases, v[7]);
  return Undefined(env);
}

napi_value Inject(napi_env env, napi_callback_info info) {
  size_t argc = 7;
  napi_value argv[7];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  double v[7] = {0, 0, 0, 0, 0, 0, 0};
  for (size_t i = 0; i < argc && i < 7; i++) napi_get_value_double(env, argv[i], &v[i]);
  Emit(static_cast<int32_t>(v[0]), static_cast<int32_t>(v[1]), v[2], v[3], v[6], v[4], v[5]);
  return Undefined(env);
}
#endif

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
    {"start", nullptr, Start, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"stop", nullptr, Stop, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"watch", nullptr, Watch, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"unwatch", nullptr, Unwatch, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
#ifndef FLOW_TOUCH_FAKE
    {"front", nullptr, Front, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"spaces", nullptr, Spaces, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"moveToSpace", nullptr, MoveToSpace, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"mission", nullptr, Mission, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"trackpad", nullptr, Trackpad, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"gestures", nullptr, Gestures, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"gesturesNow", nullptr, GesturesNow, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"reattach", nullptr, ReattachJs, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"source", nullptr, SourceJs, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
#ifdef FLOW_TOUCH_TRACKTEST
    {"_track", nullptr, TrackTest, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"_takeover", nullptr, TakeoverTest, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
#endif
    {"holdScroll", nullptr, HoldScroll, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"zoom", nullptr, Zoom, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"zoomBackNow", nullptr, ZoomBackNow, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"zoomNow", nullptr, ZoomNow, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
#else
    {"_inject", nullptr, Inject, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    {"_injectTrace", nullptr, InjectTrace, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
#endif
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  napi_add_env_cleanup_hook(env, Cleanup, nullptr);
  return exports;
}

}  // namespace

NAPI_MODULE(flow_touch, Init)
