package net.minecraft.client.gui.screens.inventory;

/** Reads where a container screen draws its slots: {@link AbstractContainerScreen}'s protected corner. */
public final class SlotOrigin {
    private SlotOrigin() {
    }

    public static int left(AbstractContainerScreen<?> screen) {
        return screen.leftPos;
    }

    public static int top(AbstractContainerScreen<?> screen) {
        return screen.topPos;
    }
}
