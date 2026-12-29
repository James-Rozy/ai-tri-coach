import Toybox.Application;
import Toybox.Background;
import Toybox.Lang;
import Toybox.System;
import Toybox.Time;
import Toybox.WatchUi;

// The app class also loads in the background, to hand over IntervalsService.
(:background)
class SplitDecisionsApp extends Application.AppBase {

    function initialize() {
        AppBase.initialize();
    }

    function getInitialView() as [WatchUi.Views] or [WatchUi.Views, WatchUi.InputDelegates] {
        scheduleIntervals();
        return [new SplitDecisionsView()];
    }

    function getServiceDelegate() as [System.ServiceDelegate] {
        return [new IntervalsService()];
    }

    // This week's totals from Intervals.icu. The face merges them with the watch's own.
    function onBackgroundData(data as Application.PersistableType) as Void {
        if (!(data instanceof Dictionary)) {
            return;
        }
        if (data["week"] == null) {
            Application.Storage.setValue("syncError", data["e"] as Application.PropertyValueType);
        } else {
            // Keep the last plan if only the plan request failed.
            var old = Application.Storage.getValue("intervals");
            if (data["p"] == null && old instanceof Dictionary && old["p"] != null && data["week"].equals(old["week"])) {
                data["p"] = old["p"];
            }
            Application.Storage.setValue("intervals", data);
            Application.Storage.deleteValue("syncError");
        }
        WatchUi.requestUpdate();
    }

    // Targets, the race and the Intervals key can change from Garmin Connect while the face is running.
    function onSettingsChanged() as Void {
        scheduleIntervals();
        WatchUi.requestUpdate();
    }

    // Every 15 minutes, only when there's an Intervals.icu key to use.
    private function scheduleIntervals() as Void {
        if (!(Toybox has :Background)) {
            return;
        }
        if (IntervalsService.apiKey().length() > 0) {
            // The face restarts often, and registering again could keep pushing the next sync back.
            if (Background.getTemporalEventRegisteredTime() == null) {
                Background.registerForTemporalEvent(new Time.Duration(15 * 60));
            }
        } else {
            Background.deleteTemporalEvent();
            Application.Storage.deleteValue("intervals");
            Application.Storage.deleteValue("syncError");
        }
    }
}
