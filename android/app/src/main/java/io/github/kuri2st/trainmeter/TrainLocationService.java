package io.github.kuri2st.trainmeter;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;

/**
 * 画面を消したり別のアプリに切り替えたりしても GPS を取り続けるフォアグラウンドサービス。
 * 測位と 1 秒ごとの合図、加速度の 1 秒ごとの要約を TrainLocationPlugin 経由で JS に渡し、通知に次駅などを表示する。
 */
public class TrainLocationService extends Service {

    interface Listener {
        void onLocation(Location loc);

        void onHeartbeat();

        /** 加速度の 1 秒ごとの要約 (MotionWindow) */
        void onMotion(MotionWindow w);
    }

    /** 加速度センサーの 1 秒分の要約。端末の座標系 (画面に対して x 右・y 上・z 手前) [m/s^2] */
    static final class MotionWindow {
        long wallMs;              // この 1 秒の始まり (壁時計)
        int n;                    // サンプル数
        double ax, ay, az;        // 加速度 (重力込み) の平均
        double sx, sy, sz;        // 加速度の各軸の標準偏差 (揺れ)
        double sm;                // 加速度の大きさの標準偏差
        int gn;                   // 重力センサーのサンプル数 (無い端末は 0)
        double gx, gy, gz;        // 重力の平均
        int peaks;                // 加速度の大きさが一時的に PEAK_TH 以上跳ねた回数 (歩くと 1 秒に 2 回ほど)

        // 集計用
        long sec;                 // この窓の秒 (センサーの時刻 / 1e9)
        double sxx, syy, szz, sMag, sMag2, sgx, sgy, sgz;
    }

    /** 加速度を取る間隔 [us] (50 Hz) */
    static final int SENSOR_US = 20000;
    /** 歩数のような山とみなす、加速度の大きさのならした値からの跳ね [m/s^2] と、山どうしの最短の間隔 [ns] */
    static final double PEAK_TH = 1.5;
    static final long PEAK_GAP_NS = 250_000_000L;

    static final String CHANNEL_ID = "train_meter_status";
    static final int NOTIFICATION_ID = 1;
    static final long INTERVAL_MS = 1000;

    static volatile Listener listener;
    private static TrainLocationService instance;
    private static String title = "train-meter";
    private static String text = "測位を開始しています";

    private LocationManager locationManager;
    private final Handler handler = new Handler(Looper.getMainLooper());

    private final Runnable heartbeat = new Runnable() {
        @Override
        public void run() {
            Listener l = listener;
            if (l != null) {
                l.onHeartbeat();
                // まとまった加速度の要約を渡す (センサーの値がまとめて届いたときは何秒分か)
                for (MotionWindow w : doneWindows) l.onMotion(w);
            }
            doneWindows.clear();
            handler.postDelayed(this, INTERVAL_MS);
        }
    };

    // ------------------------------------------------------------ 加速度
    private SensorManager sensorManager;
    private MotionWindow win;
    private final java.util.ArrayList<MotionWindow> doneWindows = new java.util.ArrayList<>();
    private float gx, gy, gz;
    private boolean hasGravity = false;
    private double magBase = -1;          // 加速度の大きさをならした値 (約 1 秒)
    private boolean aboveTh = false;
    private long lastPeakNs = 0;

    private final SensorEventListener sensorListener = new SensorEventListener() {
        @Override
        public void onSensorChanged(SensorEvent e) {
            if (e.sensor.getType() == Sensor.TYPE_GRAVITY) {
                gx = e.values[0]; gy = e.values[1]; gz = e.values[2];
                hasGravity = true;
                return;
            }
            addAccel(e.timestamp, e.values[0], e.values[1], e.values[2]);
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {}
    };

    private void addAccel(long ts, float x, float y, float z) {
        long sec = ts / 1_000_000_000L;
        if (win != null && sec != win.sec) finishWindow();
        if (win == null) {
            win = new MotionWindow();
            win.sec = sec;
            // センサーの時刻 (起動からの経過) を壁時計に直す
            long ageMs = (android.os.SystemClock.elapsedRealtimeNanos() - sec * 1_000_000_000L) / 1_000_000L;
            win.wallMs = System.currentTimeMillis() - ageMs;
        }
        MotionWindow w = win;
        double mag = Math.sqrt((double) x * x + (double) y * y + (double) z * z);
        w.n++;
        w.ax += x; w.ay += y; w.az += z;
        w.sxx += (double) x * x; w.syy += (double) y * y; w.szz += (double) z * z;
        w.sMag += mag; w.sMag2 += mag * mag;
        if (hasGravity) { w.gn++; w.sgx += gx; w.sgy += gy; w.sgz += gz; }
        // 歩数のような山: ならした大きさから PEAK_TH 以上跳ねたら 1 回 (PEAK_GAP_NS より短い間隔は数えない)
        if (magBase < 0) magBase = mag;
        magBase += (mag - magBase) * 0.02;
        boolean above = mag - magBase > PEAK_TH;
        if (above && !aboveTh && ts - lastPeakNs > PEAK_GAP_NS) { w.peaks++; lastPeakNs = ts; }
        aboveTh = above;
    }

    private void finishWindow() {
        MotionWindow w = win;
        win = null;
        if (w == null || w.n == 0) return;
        double n = w.n;
        w.ax /= n; w.ay /= n; w.az /= n;
        w.sx = Math.sqrt(Math.max(0, w.sxx / n - w.ax * w.ax));
        w.sy = Math.sqrt(Math.max(0, w.syy / n - w.ay * w.ay));
        w.sz = Math.sqrt(Math.max(0, w.szz / n - w.az * w.az));
        double mm = w.sMag / n;
        w.sm = Math.sqrt(Math.max(0, w.sMag2 / n - mm * mm));
        if (w.gn > 0) { w.gx = w.sgx / w.gn; w.gy = w.sgy / w.gn; w.gz = w.sgz / w.gn; }
        doneWindows.add(w);
        // JS 側が居ない間に溜まりすぎないように (古いものから捨てる)
        while (doneWindows.size() > 120) doneWindows.remove(0);
    }

    private void startSensors() {
        sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
        if (sensorManager == null) return;
        Sensor acc = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        Sensor grav = sensorManager.getDefaultSensor(Sensor.TYPE_GRAVITY);
        if (acc != null) sensorManager.registerListener(sensorListener, acc, SENSOR_US, handler);
        if (grav != null) sensorManager.registerListener(sensorListener, grav, SENSOR_US, handler);
    }

    private void stopSensors() {
        if (sensorManager != null) sensorManager.unregisterListener(sensorListener);
        sensorManager = null;
        win = null;
        doneWindows.clear();
    }

    /** GPS が最後に位置を返した時刻 (elapsedRealtime) */
    private long lastGpsAt = 0;
    /** GPS が黙っている (屋内・地下など) とみなすまでの時間。この間はネットワーク (Wi-Fi・基地局) の位置を使わない */
    static final long GPS_QUIET_MS = 5000;

    // API 29 以前では onStatusChanged などが抽象メソッドなので全部実装する
    private final LocationListener locationListener = new LocationListener() {
        @Override
        public void onLocationChanged(Location loc) {
            lastGpsAt = android.os.SystemClock.elapsedRealtime();
            Listener l = listener;
            if (l != null) l.onLocation(loc);
        }

        @Override
        public void onStatusChanged(String provider, int status, Bundle extras) {}

        @Override
        public void onProviderEnabled(String provider) {}

        @Override
        public void onProviderDisabled(String provider) {}
    };

    /** ネットワークの位置。GPS が取れていないときだけ JS へ渡す (GPS より粗く、混ぜると位置がぶれるため) */
    private final LocationListener networkListener = new LocationListener() {
        @Override
        public void onLocationChanged(Location loc) {
            if (android.os.SystemClock.elapsedRealtime() - lastGpsAt < GPS_QUIET_MS) return;
            Listener l = listener;
            if (l != null) l.onLocation(loc);
        }

        @Override
        public void onStatusChanged(String provider, int status, Bundle extras) {}

        @Override
        public void onProviderEnabled(String provider) {}

        @Override
        public void onProviderDisabled(String provider) {}
    };

    /** 通知の表示内容を変える (サービスが動いていなければ次の起動時に使う) */
    @SuppressLint("MissingPermission")
    static void update(Context context, String newTitle, String newText) {
        title = newTitle;
        text = newText;
        TrainLocationService s = instance;
        if (s == null) return;
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return;
        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, s.buildNotification());
        } catch (SecurityException e) {
            // 通知の権限が無い (Android 13 以降で拒否された) ときは表示しない
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        createChannel();
    }

    @SuppressLint("MissingPermission")
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION : 0;
        ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type);
        if (locationManager == null) {
            locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
            // GPS と、屋内などで GPS が取れないときのためのネットワーク (Wi-Fi・基地局)。
            // どちらか一方でも使えれば続ける (端末によってはネットワークの位置が無い)
            boolean any = false;
            try {
                locationManager.requestLocationUpdates(
                    LocationManager.GPS_PROVIDER,
                    INTERVAL_MS,
                    0f,
                    locationListener,
                    Looper.getMainLooper()
                );
                any = true;
            } catch (SecurityException | IllegalArgumentException e) {
                // GPS が無い・「正確な位置情報」が許可されていない
            }
            try {
                locationManager.requestLocationUpdates(
                    LocationManager.NETWORK_PROVIDER,
                    INTERVAL_MS,
                    0f,
                    networkListener,
                    Looper.getMainLooper()
                );
                any = true;
            } catch (SecurityException | IllegalArgumentException e) {
                // ネットワークの位置が無い端末
            }
            if (!any) {
                stopSelf();
                return START_NOT_STICKY;
            }
            handler.postDelayed(heartbeat, INTERVAL_MS);
            startSensors();
        }
        // アプリが終了させられたら作り直さない (JS 側が居ないと意味が無いため)
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(heartbeat);
        stopSensors();
        if (locationManager != null) {
            locationManager.removeUpdates(locationListener);
            locationManager.removeUpdates(networkListener);
        }
        locationManager = null;
        instance = null;
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // 最近使ったアプリの一覧から消されたら止める
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "走行中の表示", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("速度と次駅を表示します");
        ch.setShowBadge(false);
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.createNotificationChannel(ch);
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_train)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(pi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();
    }
}
