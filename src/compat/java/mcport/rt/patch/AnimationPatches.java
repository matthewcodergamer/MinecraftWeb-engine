package mcport.rt.patch;

import com.mojang.renderpearl.api.buffers.GpuBufferSlice;
import com.mojang.renderpearl.api.commands.RenderPass;
import java.util.HashMap;
import java.util.Map;
import net.minecraft.client.renderer.texture.SpriteContents;
import org.teavm.jso.JSBody;

/**
 * Animated atlas sprites (water, lava, fire, portals...) are redrawn into every mip level of the
 * atlas each time their frame changes: one draw per sprite per level, five levels on the block
 * atlas. On WebGL2 each of those draws costs several GL calls (texture, uniform range, draw), and
 * in Safari those calls were most of the frame's GL time.
 *
 * <p>Level 0 still updates on every frame change. The smaller levels, which only show the sprite
 * a few pixels wide at a distance, update on every 2nd (level 1), 4th (level 2) or 8th (levels 3+)
 * change of that sprite, so they show a recent frame instead of the current one. The first draw of
 * every sprite covers all levels. {@code ?animmips=1} restores vanilla behaviour.
 */
public final class AnimationPatches {
    private static final int[] STRIDE = {1, 2, 4, 8};
    private static final Map<SpriteContents.AnimationState, int[]> COUNTS = new HashMap<>();
    private static int enabled = -1;

    private AnimationPatches() {
    }

    /** Call site in TextureAtlas.uploadAnimationFrames: draws one sprite into one mip level. */
    public static void drawToAtlas(SpriteContents.AnimationState state, RenderPass pass, GpuBufferSlice ubo) {
        if (enabled < 0) {
            enabled = vanillaRequested() ? 0 : 1;
        }
        if (enabled == 0) {
            state.drawToAtlas(pass, ubo);
            return;
        }
        int level = 0;
        while (level < 8) {
            GpuBufferSlice s;
            try {
                s = state.getDrawUbo(level);
            } catch (RuntimeException e) {
                level = 0;
                break;
            }
            if (s == ubo) {
                break;
            }
            level++;
        }
        if (level >= 8) {
            level = 0;
        }
        int[] count = COUNTS.get(state);
        if (count == null) {
            if (COUNTS.size() > 4096) {
                COUNTS.clear();
            }
            count = new int[1];
            COUNTS.put(state, count);
        }
        if (level == 0) {
            count[0]++;
            state.drawToAtlas(pass, ubo);
            return;
        }
        int stride = STRIDE[Math.min(level, STRIDE.length - 1)];
        if ((count[0] - 1) % stride == 0) {
            state.drawToAtlas(pass, ubo);
        }
    }

    @JSBody(script = "try { return new URLSearchParams(location.search).get('animmips') === '1'; } catch (e) { return false; }")
    private static native boolean vanillaRequested();
}
