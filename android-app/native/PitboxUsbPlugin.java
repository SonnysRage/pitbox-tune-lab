package io.github.sonnysrage.pitboxtunelab;

// Minimal USB serial (CDC-ACM) bridge so the app can read blackbox logs straight off a
// Betaflight flight controller. Android's WebView has no WebUSB, so the web code talks to this instead.
// GPL-3.0, part of PitBox Tune Lab.

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.util.Base64;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "PitboxUsb")
public class PitboxUsbPlugin extends Plugin {
    private static final String ACTION_PERMISSION = "io.github.sonnysrage.pitboxtunelab.USB_PERMISSION";
    private UsbManager mgr;
    private UsbDevice dev;
    private UsbDeviceConnection conn;
    private UsbInterface dataIf, ctrlIf;
    private UsbEndpoint epIn, epOut;
    private volatile boolean running = false;
    private Thread reader;
    private BroadcastReceiver detachReceiver;

    @Override
    public void load() {
        mgr = (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
    }

    private UsbInterface findDataInterface(UsbDevice d) {
        for (int i = 0; i < d.getInterfaceCount(); i++) {
            UsbInterface itf = d.getInterface(i);
            if (itf.getInterfaceClass() != UsbConstants.USB_CLASS_CDC_DATA) continue;
            UsbEndpoint in = null, out = null;
            for (int e = 0; e < itf.getEndpointCount(); e++) {
                UsbEndpoint ep = itf.getEndpoint(e);
                if (ep.getType() != UsbConstants.USB_ENDPOINT_XFER_BULK) continue;
                if (ep.getDirection() == UsbConstants.USB_DIR_IN) in = ep; else out = ep;
            }
            if (in != null && out != null) return itf;
        }
        return null;
    }

    private UsbDevice findDevice() {
        for (UsbDevice d : mgr.getDeviceList().values()) if (findDataInterface(d) != null) return d;
        return null;
    }

    @PluginMethod
    public void open(PluginCall call) {
        if (conn != null) { closeInternal(); }
        final UsbDevice d = findDevice();
        if (d == null) { call.reject("No flight controller found. Check the USB lead and OTG adapter, and that the quad's USB lead carries data.", "NOT_FOUND"); return; }
        if (mgr.hasPermission(d)) { doOpen(call, d); return; }
        final Context ctx = getContext();
        BroadcastReceiver r = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent intent) {
                try { ctx.unregisterReceiver(this); } catch (Exception ignored) {}
                if (mgr.hasPermission(d)) doOpen(call, d);
                else call.reject("USB permission was refused.", "DENIED");
            }
        };
        ContextCompat.registerReceiver(ctx, r, new IntentFilter(ACTION_PERMISSION), ContextCompat.RECEIVER_EXPORTED);
        int flags = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;
        Intent i = new Intent(ACTION_PERMISSION).setPackage(ctx.getPackageName());
        mgr.requestPermission(d, PendingIntent.getBroadcast(ctx, 0, i, flags));
    }

    private void doOpen(PluginCall call, UsbDevice d) {
        try {
            dataIf = findDataInterface(d);
            ctrlIf = null;
            for (int i = 0; i < d.getInterfaceCount(); i++) if (d.getInterface(i).getInterfaceClass() == UsbConstants.USB_CLASS_COMM) { ctrlIf = d.getInterface(i); break; }
            epIn = null; epOut = null;
            for (int e = 0; e < dataIf.getEndpointCount(); e++) {
                UsbEndpoint ep = dataIf.getEndpoint(e);
                if (ep.getType() != UsbConstants.USB_ENDPOINT_XFER_BULK) continue;
                if (ep.getDirection() == UsbConstants.USB_DIR_IN) epIn = ep; else epOut = ep;
            }
            conn = mgr.openDevice(d);
            if (conn == null) { call.reject("Couldn't open the USB device.", "OPEN_FAILED"); return; }
            if (ctrlIf != null) conn.claimInterface(ctrlIf, true);
            if (!conn.claimInterface(dataIf, true)) { closeInternal(); call.reject("The quad's USB port is busy.", "BUSY"); return; }
            if (ctrlIf != null) {
                byte[] lineCoding = { 0x00, (byte) 0xC2, 0x01, 0x00, 0, 0, 8 }; // 115200 8N1
                conn.controlTransfer(0x21, 0x20, 0, ctrlIf.getId(), lineCoding, lineCoding.length, 1000);
                conn.controlTransfer(0x21, 0x22, 0x03, ctrlIf.getId(), null, 0, 1000); // DTR + RTS
            }
            dev = d;
            startReader();
            watchDetach();
            JSObject ret = new JSObject();
            ret.put("name", d.getProductName() != null ? d.getProductName() : "USB device");
            ret.put("vendorId", d.getVendorId());
            ret.put("productId", d.getProductId());
            call.resolve(ret);
        } catch (Exception ex) {
            closeInternal();
            call.reject("USB error: " + ex.getMessage(), "ERROR");
        }
    }

    private void startReader() {
        running = true;
        final UsbDeviceConnection c = conn;
        final UsbEndpoint in = epIn;
        reader = new Thread(() -> {
            byte[] buf = new byte[16384];
            while (running) {
                int n = c.bulkTransfer(in, buf, buf.length, 200);
                if (n > 0) {
                    JSObject o = new JSObject();
                    o.put("data", Base64.encodeToString(buf, 0, n, Base64.NO_WRAP));
                    notifyListeners("data", o);
                }
            }
        }, "pitbox-usb-reader");
        reader.start();
    }

    private void watchDetach() {
        if (detachReceiver != null) return;
        detachReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent intent) {
                UsbDevice d = intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
                if (d != null && dev != null && d.getDeviceName().equals(dev.getDeviceName())) {
                    closeInternal();
                    notifyListeners("closed", new JSObject());
                }
            }
        };
        ContextCompat.registerReceiver(getContext(), detachReceiver, new IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED), ContextCompat.RECEIVER_EXPORTED);
    }

    @PluginMethod
    public void write(PluginCall call) {
        if (conn == null) { call.reject("Not connected", "CLOSED"); return; }
        byte[] b = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
        int off = 0;
        while (off < b.length) {
            int n = conn.bulkTransfer(epOut, b, off, b.length - off, 1000);
            if (n < 0) { call.reject("USB write failed", "WRITE_FAILED"); return; }
            off += n;
        }
        call.resolve();
    }

    @PluginMethod
    public void close(PluginCall call) {
        closeInternal();
        call.resolve();
    }

    private synchronized void closeInternal() {
        running = false;
        if (reader != null) { try { reader.join(500); } catch (InterruptedException ignored) {} reader = null; }
        if (conn != null) {
            try { if (dataIf != null) conn.releaseInterface(dataIf); } catch (Exception ignored) {}
            try { if (ctrlIf != null) conn.releaseInterface(ctrlIf); } catch (Exception ignored) {}
            try { conn.close(); } catch (Exception ignored) {}
            conn = null;
        }
        if (detachReceiver != null) { try { getContext().unregisterReceiver(detachReceiver); } catch (Exception ignored) {} detachReceiver = null; }
        dev = null;
    }

    @Override
    protected void handleOnDestroy() { closeInternal(); }
}
