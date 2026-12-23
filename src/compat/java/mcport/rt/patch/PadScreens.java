package mcport.rt.patch;

import java.util.List;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.components.events.ContainerEventHandler;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.navigation.ScreenRectangle;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.client.gui.screens.inventory.SlotOrigin;
import net.minecraft.world.inventory.Slot;
import org.teavm.jso.JSBody;

/**
 * Tells the controller code (web/gamepad.js) what is on the screen: whether a menu is open, and where
 * its buttons and slots are, so the d-pad can jump between them. Does nothing until a controller is
 * in use.
 */
public final class PadScreens {
    private static final int NONE = 0;
    private static final int MENU = 1;
    private static final int CONTAINER = 2;

    private PadScreens() {
    }

    @JSBody(script = "return !!(window.__mcPad && window.__mcPad.active);")
    private static native boolean active();

    @JSBody(params = "kind", script = "window.__mcPad.screen = kind; window.__mcPad.at = performance.now();")
    private static native void publishScreen(int kind);

    /** GUI width and height, then x, y, width, height and kind (1 = text field) of every target. */
    @JSBody(params = "list", script = "window.__mcPad.targets = list ? list.split(',').map(Number) : null;")
    private static native void publishTargets(String list);

    /** Once a frame. */
    public static void publish(Minecraft minecraft, Screen screen, long frame) {
        if (!active()) {
            return;
        }
        boolean container = screen instanceof AbstractContainerScreen<?>;
        publishScreen(screen == null ? NONE : container ? CONTAINER : MENU);
        if (screen == null) {
            if ((frame & 15) == 0) {
                publishTargets(null);
            }
            return;
        }
        if ((frame & 3) != 0) {
            return;
        }
        StringBuilder out = new StringBuilder(512);
        out.append(screen.width).append(',').append(screen.height);
        try {
            if (screen instanceof AbstractContainerScreen<?> slots) {
                int left = SlotOrigin.left(slots);
                int top = SlotOrigin.top(slots);
                for (Slot slot : slots.getMenu().slots) {
                    if (slot.isActive()) {
                        add(out, left + slot.x, top + slot.y, 16, 16, 0);
                    }
                }
            }
            collect(out, screen.children(), 0, 0, screen.width, screen.height, 0);
        } catch (RuntimeException e) {
            // a screen in the middle of rebuilding itself: publish what was found
        }
        publishTargets(out.toString());
    }

    private static void collect(StringBuilder out, List<? extends GuiEventListener> children, int x0, int y0, int x1,
            int y1, int depth) {
        for (GuiEventListener child : children) {
            if (child instanceof AbstractWidget widget && (!widget.visible || !widget.active)) {
                continue;
            }
            ScreenRectangle r = child.getRectangle();
            boolean known = r.width() > 0 && r.height() > 0;
            if (child instanceof ContainerEventHandler group && depth < 5) {
                List<? extends GuiEventListener> inner = group.children();
                if (!inner.isEmpty()) {
                    // what a list has scrolled out of its frame cannot be clicked
                    if (known) {
                        collect(out, inner, Math.max(x0, r.left()), Math.max(y0, r.top()), Math.min(x1, r.right()),
                                Math.min(y1, r.bottom()), depth + 1);
                    } else {
                        collect(out, inner, x0, y0, x1, y1, depth + 1);
                    }
                    continue;
                }
            }
            if (!known) {
                continue;
            }
            int cx = r.left() + r.width() / 2;
            int cy = r.top() + r.height() / 2;
            if (cx >= x0 && cx < x1 && cy >= y0 && cy < y1) {
                add(out, r.left(), r.top(), r.width(), r.height(), child instanceof EditBox ? 1 : 0);
            }
        }
    }

    private static void add(StringBuilder out, int x, int y, int width, int height, int kind) {
        out.append(',').append(x).append(',').append(y).append(',').append(width).append(',').append(height)
                .append(',').append(kind);
    }
}
