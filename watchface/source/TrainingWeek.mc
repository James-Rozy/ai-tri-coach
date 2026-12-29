import Toybox.Activity;
import Toybox.Application;
import Toybox.Lang;
import Toybox.Time;
import Toybox.Time.Gregorian;
import Toybox.UserProfile;

// Index order used everywhere for the three sports.
const SPORT_SWIM = 0;
const SPORT_BIKE = 1;
const SPORT_RUN = 2;

// This week's swim, bike and run, Monday to now. Counts activities recorded on the watch,
// plus anything Intervals.icu has (like Zwift rides) when an Intervals key is set.
// Polo and other manual Strava entries still won't count.
class TrainingWeek {

    var meters as Array<Float> = [0.0, 0.0, 0.0] as Array<Float>;
    var seconds as Array<Number> = [0, 0, 0] as Array<Number>;
    // One entry per day, Monday first. Bit 0 swim, bit 1 bike, bit 2 run.
    var dayMask as Array<Number> = [0, 0, 0, 0, 0, 0, 0] as Array<Number>;
    // This week's planned minutes per sport from Intervals.icu, or null without it.
    var plannedMinutes as Array<Number>? = null;
    // What to show when Intervals.icu hasn't synced lately, or null when all is well.
    var syncNote as String? = null;

    function initialize() {
    }

    function load() as Void {
        meters = [0.0, 0.0, 0.0] as Array<Float>;
        seconds = [0, 0, 0] as Array<Number>;
        dayMask = [0, 0, 0, 0, 0, 0, 0] as Array<Number>;
        plannedMinutes = null;
        syncNote = IntervalsService.apiKey().length() > 0 ? findSyncNote() : null;
        if (!(UserProfile has :getUserActivityHistory)) {
            mergeIntervals();
            return;
        }
        var weekStart = mondayStart();
        var history = UserProfile.getUserActivityHistory();
        var activity = history.next();
        while (activity != null) {
            var sport = sportIndex(activity.type);
            var start = activity.startTime;
            if (sport >= 0 && start != null && start.value() >= weekStart) {
                if (activity.distance != null) {
                    meters[sport] += activity.distance.toFloat();
                }
                if (activity.duration != null) {
                    seconds[sport] += activity.duration.value();
                }
                var day = (start.value() - weekStart) / Gregorian.SECONDS_PER_DAY;
                if (day >= 0 && day < 7) {
                    dayMask[day] = dayMask[day] | (1 << sport);
                }
            }
            activity = history.next();
        }
        mergeIntervals();
    }

    // Quiet if this week synced in the last 12 hours, so a night away from the phone is fine.
    private function findSyncNote() as String? {
        var data = Application.Storage.getValue("intervals");
        if (data instanceof Dictionary && IntervalsService.mondayString().equals(data["week"])) {
            var synced = data["t"];
            if (synced instanceof Number && Time.now().value() - synced < 12 * Gregorian.SECONDS_PER_HOUR) {
                return null;
            }
        }
        var error = Application.Storage.getValue("syncError");
        return error instanceof Number ? "SYNC ERROR " + error : "SYNCING";
    }

    // Intervals.icu also has the watch's activities once they sync, so take the larger
    // total per sport rather than adding. A just-finished watch activity still counts
    // before it syncs, and a Zwift ride counts once Zwift uploads it.
    private function mergeIntervals() as Void {
        var data = Application.Storage.getValue("intervals");
        if (!(data instanceof Dictionary)) {
            return;
        }
        var week = data["week"];
        if (!(week instanceof String) || !week.equals(IntervalsService.mondayString())) {
            return;
        }
        var m = data["m"];
        var s = data["s"];
        var d = data["d"];
        if (!(m instanceof Array) || !(s instanceof Array) || !(d instanceof Array)) {
            return;
        }
        for (var i = 0; i < 3; i++) {
            if (m[i] instanceof Number && (m[i] as Number).toFloat() > meters[i]) {
                meters[i] = (m[i] as Number).toFloat();
            }
            if (s[i] instanceof Number && (s[i] as Number) > seconds[i]) {
                seconds[i] = s[i] as Number;
            }
        }
        var p = data["p"];
        if (p instanceof Array && p.size() == 3) {
            plannedMinutes = [0, 0, 0] as Array<Number>;
            for (var i = 0; i < 3; i++) {
                if (p[i] instanceof Number) {
                    plannedMinutes[i] = (p[i] as Number) / 60;
                }
            }
            // A week with nothing planned at all falls back to the target settings.
            if (plannedMinutes[0] + plannedMinutes[1] + plannedMinutes[2] == 0) {
                plannedMinutes = null;
            }
        }
        for (var day = 0; day < 7 && day < d.size(); day++) {
            if (d[day] instanceof Number) {
                dayMask[day] = dayMask[day] | (d[day] as Number);
            }
        }
    }

    function totalMinutes() as Number {
        return (seconds[SPORT_SWIM] + seconds[SPORT_BIKE] + seconds[SPORT_RUN]) / 60;
    }

    // 0 for Monday through 6 for Sunday.
    static function todayIndex() as Number {
        var info = Gregorian.info(Time.now(), Time.FORMAT_SHORT);
        return ((info.day_of_week as Number) + 5) % 7;
    }

    // Local midnight at the start of this Monday, in epoch seconds.
    private function mondayStart() as Number {
        return Time.today().value() - TrainingWeek.todayIndex() * Gregorian.SECONDS_PER_DAY;
    }

    private function sportIndex(type as Activity.Sport?) as Number {
        if (type == Activity.SPORT_SWIMMING) {
            return SPORT_SWIM;
        } else if (type == Activity.SPORT_CYCLING) {
            return SPORT_BIKE;
        } else if (type == Activity.SPORT_RUNNING) {
            return SPORT_RUN;
        }
        return -1;
    }
}
