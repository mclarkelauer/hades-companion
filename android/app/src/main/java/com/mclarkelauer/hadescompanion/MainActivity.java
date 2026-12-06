package com.mclarkelauer.hadescompanion;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** Full-screen WebView running the Hades Companion web app, with a bridge
 *  that reads the HadesLive mod's state.json from shared storage. */
public class MainActivity extends Activity {

    private static final String PREFS = "hc";
    private static final String KEY_PATH = "statePath";

    // Where the mod's state file is looked for when no path has been set.
    // state.json: written by the mod (32-bit game).
    // console.log: the game's console output, saved by launch-hades.bat (64-bit game).
    private static final String[] DEFAULT_PATHS = {
        "Download/HadesLive/state.json",
        "HadesLive/state.json",
        "Download/state.json",
        "Download/HadesLive/console.log",
        "Download/console.log",
    };

    private WebView web;
    private SharedPreferences prefs;

    // Native watcher: checks the state file twice a second and pushes any
    // change straight into the page, so updates don't depend on the page's
    // own timers (which Android can slow down for a window that isn't focused).
    private static final long WATCH_MS = 500;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean pageReady = false;
    private final Runnable watcher = new Runnable() {
        @Override public void run() {
            try { checkForChange(); } catch (Exception ignored) { }
            handler.postDelayed(this, WATCH_MS);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        web.setBackgroundColor(0xFF0A0506);
        web.addJavascriptInterface(new Bridge(), "HadesBridge");
        web.setWebViewClient(new android.webkit.WebViewClient() {
            @Override public void onPageFinished(WebView view, String url) {
                pageReady = true;
                lastPushed = null;          // push the current state once
            }
        });
        setContentView(web);
        web.loadUrl("file:///android_asset/www/index.html");

        requestFileAccess();
    }

    private void requestFileAccess() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
            try {
                Intent i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:" + getPackageName()));
                startActivity(i);
            } catch (Exception e) {
                startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
            }
        } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            requestPermissions(new String[]{android.Manifest.permission.READ_EXTERNAL_STORAGE}, 1);
        }
    }

    // A path set in the app wins; otherwise the most recently written of the
    // default locations (an old file elsewhere can't hide the live one).
    private File resolveStateFile() {
        String custom = prefs.getString(KEY_PATH, "");
        if (!custom.isEmpty()) return new File(custom);
        File root = Environment.getExternalStorageDirectory();
        File newest = null;
        for (String rel : DEFAULT_PATHS) {
            File f = new File(root, rel);
            if (f.exists() && (newest == null || f.lastModified() > newest.lastModified())) newest = f;
        }
        return newest != null ? newest : new File(root, DEFAULT_PATHS[0]);
    }

    private static String readFile(File f) throws IOException {
        return StateSource.read(f);
    }

    // Compares the file's contents, not its timestamp and size: shared storage
    // often keeps modified times to the second, and many updates don't change
    // the size (health 88 -> 87), so two writes in one second looked identical.
    // The file is small; reading it twice a second costs nothing.
    private String lastPushed = null;

    private void checkForChange() {
        if (!pageReady) return;
        File f = resolveStateFile();
        if (!f.exists()) return;
        String raw;
        try { raw = readFile(f); } catch (IOException | SecurityException e) { return; }
        if (raw.isEmpty() || raw.equals(lastPushed)) return;   // empty = caught mid-write
        lastPushed = raw;
        // The file's last-modified time is the update's timestamp: the game's
        // Lua can't read the clock, but Android records when it was written.
        String js = "typeof Live !== 'undefined' && Live.push(" + JSONObject.quote(raw) + ", " + f.lastModified() + ")";
        web.evaluateJavascript(js, null);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) { web.onResume(); web.resumeTimers(); }
        handler.removeCallbacks(watcher);
        handler.post(watcher);
    }

    // Deliberately keep watching in onPause: on a dual-screen device this
    // window is often "paused" while the game has focus on the other screen.

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(watcher);
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    /** Exposed to JavaScript as window.HadesBridge. */
    public class Bridge {
        @JavascriptInterface
        public String readState() {
            File f = resolveStateFile();
            if (!f.exists()) return "";
            try {
                return readFile(f);
            } catch (IOException | SecurityException e) {
                return "{\"error\":\"can't read " + f.getPath().replace("\"", "'") + " (allow All files access)\"}";
            }
        }

        /** When the state file was last written (ms since epoch), 0 if missing. */
        @JavascriptInterface
        public long getStateModified() {
            File f = resolveStateFile();
            return f.exists() ? f.lastModified() : 0;
        }

        @JavascriptInterface
        public String getAppVersion() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }

        /** The path set in the app, or "" when choosing automatically. */
        @JavascriptInterface
        public String getCustomPath() {
            return prefs.getString(KEY_PATH, "");
        }

        @JavascriptInterface
        public String getStatePath() {
            return resolveStateFile().getAbsolutePath();
        }

        @JavascriptInterface
        public void setStatePath(String path) {
            prefs.edit().putString(KEY_PATH, path == null ? "" : path.trim()).apply();
        }
    }
}
