import Toybox.Application;
import Toybox.Background;
import Toybox.Communications;
import Toybox.Lang;
import Toybox.PersistedContent;
import Toybox.StringUtil;
import Toybox.System;
import Toybox.Time;
import Toybox.Time.Gregorian;

// Runs in the background every 15 minutes. Asks Intervals.icu (through the phone) for
// this week's activities, so rides recorded by Zwift or anything else count, not
// just what the watch recorded. Hands the week's totals back to the app.
(:background)
class IntervalsService extends System.ServiceDelegate {

    private var _auth as String = "";
    private var _result as Dictionary? = null;

    function initialize() {
        ServiceDelegate.initialize();
    }

    function onTemporalEvent() as Void {
        var key = IntervalsService.apiKey();
        if (key.length() == 0) {
            Background.exit(null);
            return;
        }
        var monday = IntervalsService.mondayString();
        _auth = StringUtil.convertEncodedString("API_KEY:" + key, {
            :fromRepresentation => StringUtil.REPRESENTATION_STRING_PLAIN_TEXT,
            :toRepresentation => StringUtil.REPRESENTATION_STRING_BASE64
        }) as String;
        // Athlete "0" means the athlete who owns the key.
        Communications.makeWebRequest(
            "https://intervals.icu/api/v1/athlete/0/activities",
            {
                "oldest" => monday,
                "fields" => "type,moving_time,distance,start_date_local"
            },
            {
                :method => Communications.HTTP_REQUEST_METHOD_GET,
                :headers => { "Authorization" => "Basic " + _auth },
                :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
            },
            method(:onResponse)
        );
    }

    // Second request: the week's planned workouts, so each ring fills toward that
    // sport's planned time. Without it the face falls back to the target settings.
    private function requestPlan(monday as String) as Void {
        Communications.makeWebRequest(
            "https://intervals.icu/api/v1/athlete/0/events",
            {
                "oldest" => monday,
                "newest" => IntervalsService.sundayString(),
                "category" => "WORKOUT",
                "fields" => "type,moving_time"
            },
            {
                :method => Communications.HTTP_REQUEST_METHOD_GET,
                :headers => { "Authorization" => "Basic " + _auth },
                :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
            },
            method(:onPlan)
        );
    }

    function onPlan(code as Number, response as Null or Dictionary or String or PersistedContent.Iterator) as Void {
        var data = response as Object or Null;
        var result = _result;
        if (result == null) {
            Background.exit(null);
            return;
        }
        if (code == 200 && data instanceof Array) {
            var planned = [0, 0, 0];
            var list = data as Array;
            for (var i = 0; i < list.size(); i++) {
                var e = list[i];
                if (!(e instanceof Dictionary)) {
                    continue;
                }
                var sport = IntervalsService.sportIndex(e["type"]);
                var time = e["moving_time"];
                if (sport >= 0 && (time instanceof Number || time instanceof Float || time instanceof Double)) {
                    planned[sport] += time.toNumber();
                }
            }
            result["p"] = planned;
        }
        Background.exit(result);
    }

    function onResponse(code as Number, response as Null or Dictionary or String or PersistedContent.Iterator) as Void {
        // The SDK's callback type leaves out Array, which is what a JSON list arrives as.
        var data = response as Object or Null;
        if (code != 200 || !(data instanceof Array)) {
            Background.exit(null);
            return;
        }
        var monday = IntervalsService.mondayString();
        var mondayDay = IntervalsService.dayNumber(monday);
        var meters = [0, 0, 0];
        var seconds = [0, 0, 0];
        var days = [0, 0, 0, 0, 0, 0, 0];
        var list = data as Array;
        for (var i = 0; i < list.size(); i++) {
            var a = list[i];
            if (!(a instanceof Dictionary)) {
                continue;
            }
            var sport = IntervalsService.sportIndex(a["type"]);
            if (sport < 0) {
                continue;
            }
            var dist = a["distance"];
            if (dist instanceof Number || dist instanceof Float || dist instanceof Double) {
                meters[sport] += dist.toNumber();
            }
            var time = a["moving_time"];
            if (time instanceof Number || time instanceof Float || time instanceof Double) {
                seconds[sport] += time.toNumber();
            }
            var start = a["start_date_local"];
            if (start instanceof String && start.length() >= 10) {
                var day = IntervalsService.dayNumber(start.substring(0, 10) as String) - mondayDay;
                if (day >= 0 && day < 7) {
                    days[day] = (days[day] as Number) | (1 << sport);
                }
            }
        }
        _result = { "week" => monday, "m" => meters, "s" => seconds, "d" => days };
        requestPlan(monday);
    }

    // The setting wins; the key pasted into IntervalsKey.mc is the fallback.
    static function apiKey() as String {
        var key = null;
        try {
            key = Application.Properties.getValue("IntervalsApiKey");
        } catch (e) {
            key = null;
        }
        if (key instanceof String && key.length() > 0) {
            return key;
        }
        return IntervalsKey.API_KEY;
    }

    // This week's Monday as YYYY-MM-DD, local time.
    static function mondayString() as String {
        return IntervalsService.weekDayString(0);
    }

    static function sundayString() as String {
        return IntervalsService.weekDayString(6);
    }

    // A day of this week (0 Monday to 6 Sunday) as YYYY-MM-DD, local time.
    static function weekDayString(offset as Number) as String {
        var info = Gregorian.info(Time.now(), Time.FORMAT_SHORT);
        var back = ((info.day_of_week as Number) + 5) % 7;
        var day = Time.today().add(new Time.Duration((offset - back) * Gregorian.SECONDS_PER_DAY));
        var m = Gregorian.info(day, Time.FORMAT_SHORT);
        return Lang.format("$1$-$2$-$3$", [
            m.year, (m.month as Number).format("%02d"), (m.day as Number).format("%02d")
        ]);
    }

    // Whole days since the epoch for a YYYY-MM-DD date, to count days between dates.
    static function dayNumber(date as String) as Number {
        var y = date.substring(0, 4).toNumber();
        var mo = date.substring(5, 7).toNumber();
        var d = date.substring(8, 10).toNumber();
        if (y == null || mo == null || d == null) {
            return -100;
        }
        var moment = Gregorian.moment({ :year => y, :month => mo, :day => d, :hour => 0, :minute => 0, :second => 0 });
        return moment.value() / Gregorian.SECONDS_PER_DAY;
    }

    // Intervals.icu activity types (Strava's names) to 0 swim, 1 bike, 2 run, as in TrainingWeek.
    static function sportIndex(type) as Number {
        if (!(type instanceof String)) {
            return -1;
        }
        if (type.equals("Swim") || type.equals("OpenWaterSwim")) {
            return 0;
        }
        if (type.equals("Run") || type.equals("VirtualRun") || type.equals("TrailRun")) {
            return 2;
        }
        // Ride, VirtualRide, GravelRide, MountainBikeRide, EBikeRide and so on.
        var n = type.length();
        if (n >= 4 && type.substring(n - 4, n).equals("Ride")) {
            return 1;
        }
        return -1;
    }
}
