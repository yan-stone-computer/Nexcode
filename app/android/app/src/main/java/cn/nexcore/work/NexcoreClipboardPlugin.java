package cn.nexcore.work;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

@CapacitorPlugin(name = "NexcoreClipboard")
public class NexcoreClipboardPlugin extends Plugin {
    @PluginMethod
    public void read(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            ClipData clip = clipboard.getPrimaryClip();
            CharSequence text = clip != null && clip.getItemCount() > 0
                    ? clip.getItemAt(0).coerceToText(getContext())
                    : "";
            JSObject result = new JSObject();
            result.put("text", text.toString());
            call.resolve(result);
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        String text = call.getString("text");
        if (text == null) {
            call.reject("缺少要复制的文本");
            return;
        }
        getActivity().runOnUiThread(() -> {
            ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            clipboard.setPrimaryClip(ClipData.newPlainText("NexcoreWork", text));
            call.resolve();
        });
    }

    @PluginMethod
    public void isEmulator(PluginCall call) {
        String fingerprint = Build.FINGERPRINT.toLowerCase();
        String model = Build.MODEL.toLowerCase();
        String product = Build.PRODUCT.toLowerCase();
        String hardware = Build.HARDWARE.toLowerCase();
        boolean emulator = fingerprint.contains("generic")
                || fingerprint.contains("emulator")
                || fingerprint.contains("sdk_gphone")
                || model.contains("google_sdk")
                || model.contains("emulator")
                || model.contains("android sdk built for")
                || product.contains("sdk_gphone")
                || product.contains("emulator")
                || hardware.contains("goldfish")
                || hardware.contains("ranchu");
        JSObject result = new JSObject();
        result.put("emulator", emulator);
        call.resolve(result);
    }

    @PluginMethod
    public void requestPairing(PluginCall call) {
        new Thread(() -> {
            for (String host : new String[] { "10.0.2.2", "10.0.3.2" }) {
                for (int port = 4317; port <= 4331; port++) {
                    HttpURLConnection connection = null;
                    try {
                        connection = (HttpURLConnection) new URL(
                                "http://" + host + ":" + port + "/api/mobile/emulator-pairing").openConnection();
                        connection.setRequestMethod("POST");
                        connection.setConnectTimeout(350);
                        connection.setReadTimeout(1500);
                        connection.setDoOutput(true);
                        connection.setRequestProperty("Content-Type", "application/json");
                        connection.setRequestProperty("X-Nexcore-Emulator", "1");
                        try (OutputStream output = connection.getOutputStream()) {
                            output.write("{}".getBytes(StandardCharsets.UTF_8));
                        }
                        int status = connection.getResponseCode();
                        InputStream stream = status >= 200 && status < 300
                                ? connection.getInputStream()
                                : connection.getErrorStream();
                        String response = readText(stream);
                        if (status != 200) continue;
                        JSONObject root = new JSONObject(response);
                        JSONObject data = root.optJSONObject("data");
                        String payload = data == null ? "" : data.optString("pairPayload", "");
                        if (!payload.isEmpty()) {
                            JSObject result = new JSObject();
                            result.put("pairPayload", payload);
                            call.resolve(result);
                            return;
                        }
                    } catch (Exception ignored) {
                        // 端口未监听或当前不是模拟器时继续尝试下一个地址。
                    } finally {
                        if (connection != null) connection.disconnect();
                    }
                }
            }
            call.reject("没有找到正在运行的电脑端 NexcoreWork");
        }).start();
    }

    private static String readText(InputStream stream) throws Exception {
        if (stream == null) return "";
        StringBuilder text = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) text.append(line);
        }
        return text.toString();
    }
}
