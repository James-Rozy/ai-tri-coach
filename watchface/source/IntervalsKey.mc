import Toybox.Lang;

// Your Intervals.icu API key, for a face you sideload (sideloaded faces can't read
// settings from Garmin Connect). Find it in Intervals.icu under Settings > Developer
// Settings. Paste it between the quotes, then run this once so git never commits it:
//   git update-index --skip-worktree watchface/source/IntervalsKey.mc
// Leave it empty to use only the "Intervals.icu API key" setting.
(:background)
module IntervalsKey {
    const API_KEY = "";
}
