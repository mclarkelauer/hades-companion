package com.mclarkelauer.hadescompanion;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/** Full-screen WebView running the Hades Companion web app, with a bridge
 *  that reads the HadesLive mod's state.json from shared storage. */
public class MainActivity extends Activity {

    private static final String PREFS = "hc";
    private static final String KEY_PATH = "statePath";

    // Where the mod's state file is looked for when no path has been set.
    private static final String[] DEFAULT_PATHS = {
        "Download/HadesLive/state.json",
        "HadesLive/state.json",
        "Download/state.json",
    };

    private WebView web;
    private SharedPreferences prefs;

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

    private File resolveStateFile() {
        String custom = prefs.getString(KEY_PATH, "");
        if (!custom.isEmpty()) return new File(custom);
        File root = Environment.getExternalStorageDirectory();
        for (String rel : DEFAULT_PATHS) {
            File f = new File(root, rel);
            if (f.exists()) return f;
        }
        return new File(root, DEFAULT_PATHS[0]);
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
            try (FileInputStream in = new FileInputStream(f)) {
                java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                return new String(out.toByteArray(), StandardCharsets.UTF_8);
            } catch (IOException | SecurityException e) {
                return "{\"error\":\"can't read " + f.getPath().replace("\"", "'") + " (allow All files access)\"}";
            }
        }

        @JavascriptInterface
        public String getAppVersion() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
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
