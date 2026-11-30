package io.github.sonnysrage.pitboxtunelab;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PitboxUsbPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
