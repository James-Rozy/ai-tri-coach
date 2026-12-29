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
                :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_TEXT_PLAIN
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
                :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_TEXT_PLAIN
            },
            method(:onPlan)
        );
    }

    function onPlan(code as Number, response as Null or Dictionary or String or PersistedContent.Iterator) as Void {
        var result = _result;
        if (result == null) {
            Background.exit({ "e" => code });
            return;
        }
        if (code == 200 && response instanceof String) {
            var planned = [0, 0, 0];
            var list = IntervalsService.records(response);
            for (var i = 0; i < list.size(); i++) {
                var sport = IntervalsService.sportIndex(IntervalsService.field(list[i], "type"));
                if (sport >= 0) {
                    planned[sport] += IntervalsService.numberField(list[i], "moving_time");
                }
            }
            result["p"] = planned;
        }
        Background.exit(result);
    }

    function onResponse(code as Number, response as Null or Dictionary or String or PersistedContent.Iterator) as Void {
        if (code != 200 || !(response instanceof String)) {
            // The face shows this code, since nothing else on the watch would.
            Background.exit({ "e" => code });
            return;
        }
        var monday = IntervalsService.mondayString();
        var mondayDay = IntervalsService.dayNumber(monday);
        var meters = [0, 0, 0];
        var seconds = [0, 0, 0];
        var days = [0, 0, 0, 0, 0, 0, 0];
        var list = IntervalsService.records(response);
        for (var i = 0; i < list.size(); i++) {
            var sport = IntervalsService.sportIndex(IntervalsService.field(list[i], "type"));
            if (sport < 0) {
                continue;
            }
            meters[sport] += IntervalsService.numberField(list[i], "distance");
            seconds[sport] += IntervalsService.numberField(list[i], "moving_time");
            var start = IntervalsService.field(list[i], "start_date_local");
            if (start != null && start.length() >= 10) {
                var day = IntervalsService.dayNumber(start.substring(0, 10) as String) - mondayDay;
                if (day >= 0 && day < 7) {
                    days[day] = (days[day] as Number) | (1 << sport);
                }
            }
        }
        _result = { "week" => monday, "t" => Time.now().value(), "m" => meters, "s" => seconds, "d" => days };
        requestPlan(monday);
    }

    // Intervals.icu answers with a JSON list, but Connect IQ only promises to parse JSON
    // objects, and some watches reject a list. So the reply is read as text. The "fields"
    // we ask for are flat, with no braces or commas inside the values.
    static function records(text as String) as Array<String> {
        var out = [] as Array<String>;
        var rest = text;
        var end = rest.find("}");
        while (end != null) {
            out.add(rest.substring(0, end) as String);
            rest = rest.substring(end + 1, rest.length()) as String;
            end = rest.find("}");
        }
        return out;
    }

    // One value from a record as text, without quotes, or null if it isn't there.
    static function field(record as String, name as String) as String? {
        var tag = "\"" + name + "\":";
        var at = record.find(tag);
        if (at == null) {
            return null;
        }
        var value = record.substring(at + tag.length(), record.length()) as String;
        var comma = value.find(",");
        if (comma != null) {
            value = value.substring(0, comma) as String;
        }
        var quote = value.find("\"");
        if (quote != null) {
            value = value.substring(quote + 1, value.length()) as String;
            quote = value.find("\"");
            if (quote != null) {
                value = value.substring(0, quote) as String;
            }
        }
        return value;
    }

    static function numberField(record as String, name as String) as Number {
        var value = IntervalsService.field(record, name);
        var number = value != null ? value.toFloat() : null;
        return number != null ? number.toNumber() : 0;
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
    static function sportIndex(type as String?) as Number {
        if (type == null) {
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
