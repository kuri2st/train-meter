package io.github.kuri2st.trainmeter;

import android.Manifest;
import android.content.Intent;
import android.location.Location;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * JS (docs/app.js) から使う位置取得。window.Capacitor.Plugins.TrainLocation
 *   start()                       権限を確認してサービスを開始。以後 "location" と "tick"、加速度の要約の "motion" イベントを送る
 *   stop()                        サービスを止める
 *   setNotification({title, text}) 通知の表示を変える
 *   shareFile({name, text})       テキストをファイルにして共有画面を出す (走行ログの書き出し)
 */
@CapacitorPlugin(
    name = "TrainLocation",
    permissions = {
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }),
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class TrainLocationPlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        boolean needLoc = getPermissionState("location") != PermissionState.GRANTED;
        boolean needNotif = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            getPermissionState("notifications") == PermissionState.PROMPT;
        if (needLoc && needNotif) requestPermissionForAliases(new String[] { "location", "notifications" }, call, "permCallback");
        else if (needLoc) requestPermissionForAlias("location", call, "permCallback");
        else if (needNotif) requestPermissionForAlias("notifications", call, "permCallback");
        else startService(call);
    }

    @PermissionCallback
    private void permCallback(PluginCall call) {
        if (getPermissionState("location") == PermissionState.GRANTED) startService(call);
        else call.reject("位置情報の権限がありません");
    }

    private void startService(PluginCall call) {
        TrainLocationService.listener = new TrainLocationService.Listener() {
            @Override
            public void onLocation(Location loc) {
                JSObject o = new JSObject();
                o.put("lat", loc.getLatitude());
                o.put("lon", loc.getLongitude());
                o.put("accuracy", loc.hasAccuracy() ? loc.getAccuracy() : 9999);
                if (loc.hasSpeed()) o.put("speed", loc.getSpeed());
                if (loc.hasBearing()) o.put("heading", loc.getBearing());
                o.put("time", loc.getTime());
                notifyListeners("location", o);
            }

            @Override
            public void onHeartbeat() {
                JSObject o = new JSObject();
                o.put("t", System.currentTimeMillis());   // 画面側が止められて遅れて届いたとき、元の時刻で処理できるように
                notifyListeners("tick", o);
            }

            @Override
            public void onMotion(TrainLocationService.MotionWindow w) {
                JSObject o = new JSObject();
                o.put("t", w.wallMs);
                o.put("n", w.n);
                o.put("ax", w.ax); o.put("ay", w.ay); o.put("az", w.az);
                o.put("sx", w.sx); o.put("sy", w.sy); o.put("sz", w.sz);
                o.put("sm", w.sm);
                if (w.gn > 0) { o.put("gx", w.gx); o.put("gy", w.gy); o.put("gz", w.gz); }
                o.put("pk", w.peaks);
                notifyListeners("motion", o);
            }
        };
        ContextCompat.startForegroundService(getContext(), new Intent(getContext(), TrainLocationService.class));
        setKeepScreenOn(true);
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopService();
        setKeepScreenOn(false);
        call.resolve();
    }

    @PluginMethod
    public void setNotification(PluginCall call) {
        TrainLocationService.update(getContext(), call.getString("title", "train-meter"), call.getString("text", ""));
        call.resolve();
    }

    @PluginMethod
    public void shareFile(PluginCall call) {
        String name = call.getString("name", "train-meter.csv").replaceAll("[\\\\/:*?\"<>|]", "_");
        String text = call.getString("text", "");
        try {
            File dir = new File(getContext().getCacheDir(), "logs");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new Exception("保存先を作れません");
            File f = new File(dir, name);
            try (OutputStream os = new FileOutputStream(f)) {
                os.write(text.getBytes(StandardCharsets.UTF_8));
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("text/csv");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.putExtra(Intent.EXTRA_SUBJECT, name);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, name);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(chooser);
            call.resolve();
        } catch (Exception e) {
            call.reject("書き出せませんでした: " + e.getMessage());
        }
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private boolean background = false;

    /**
     * 裏に回ると、1 分ほどで WebView の JS が止められ、測位が表に戻ったときにまとめて届いていた
     * (通知も止まったままになる)。記録中は WebView に「見えている」と伝えて動かし続ける。
     * 画面の描画は要らないので、裏にいることは "background" イベントで JS に知らせる
     */
    @Override
    protected void handleOnStop() {
        background = true;
        notifyBackground();
        // 見えなくなった通知 (GONE) が WebView に届いた後に上書きする
        mainHandler.postDelayed(() -> {
            if (background && TrainLocationService.listener != null) {
                getBridge().getWebView().dispatchWindowVisibilityChanged(View.VISIBLE);
            }
        }, 1000);
    }

    @Override
    protected void handleOnStart() {
        background = false;
        notifyBackground();
    }

    private void notifyBackground() {
        JSObject o = new JSObject();
        o.put("on", background);
        notifyListeners("background", o);
    }

    @Override
    protected void handleOnDestroy() {
        stopService();
    }

    private void stopService() {
        TrainLocationService.listener = null;
        getContext().stopService(new Intent(getContext(), TrainLocationService.class));
    }

    /** アプリを開いている間は画面を点けたままにする (ブラウザ版の Wake Lock の代わり) */
    private void setKeepScreenOn(boolean on) {
        if (getActivity() == null) return;
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
    }
}
