package mcport.rt.patch;

import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.layouts.GridLayout;
import net.minecraft.client.gui.layouts.LayoutElement;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.contents.TranslatableContents;
import org.teavm.jso.JSBody;

/**
 * Adds a real "Shader Packs..." button to the Options screen, directly under
 * "Resource Packs...", like a shader loader does in Java Edition.
 *
 * <p>{@code OptionsScreen.init} fills a two-column grid with
 * {@code GridLayout.RowHelper.addChild}: ... Resource Packs, Accessibility,
 * Telemetry, Credits. Every {@code RowHelper.addChild(T)} call site is routed
 * here; the call is made unchanged, and only when Accessibility follows
 * Resource Packs in the same grid is one more cell added. That cell lands in the
 * next row's left column, under Resource Packs, and the screen registers it with
 * the rest of its grid, so it lays out, renders, narrates and clicks like any
 * vanilla button. Pressing it opens the shader pack screen of the browser page
 * (play.html, {@code window.__mcShaderPacks}). Every other grid is untouched.</p>
 */
public final class OptionsScreenPatches {
    private OptionsScreenPatches() {
    }

    private static Object lastHelper;
    private static String lastKey = "";

    public static LayoutElement addChild(GridLayout.RowHelper helper, LayoutElement element) {
        LayoutElement added = helper.addChild(element);
        String key = translationKey(element);
        boolean afterPacks = helper == lastHelper && "options.resourcepack".equals(lastKey);
        lastHelper = helper;
        lastKey = key;
        if (afterPacks && "options.accessibility".equals(key)) {
            int width = element instanceof AbstractWidget ? ((AbstractWidget) element).getWidth() : 150;
            Button shaders = Button.builder(Component.literal("Shader Packs..."), button -> openShaderPacks())
                    .width(width)
                    .build();
            helper.addChild(shaders);
            lastKey = "browser.shaderpacks";
        }
        return added;
    }

    private static String translationKey(LayoutElement element) {
        if (!(element instanceof AbstractWidget)) {
            return "";
        }
        Component message = ((AbstractWidget) element).getMessage();
        if (message != null && message.getContents() instanceof TranslatableContents) {
            return ((TranslatableContents) message.getContents()).getKey();
        }
        return "";
    }

    @JSBody(script = "if (window.__mcShaderPacks) window.__mcShaderPacks.open();")
    private static native void openShaderPacks();
}
