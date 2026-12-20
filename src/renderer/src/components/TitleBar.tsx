import Copy from 'lucide-solid/icons/copy';
import Minus from 'lucide-solid/icons/minus';
import Square from 'lucide-solid/icons/square';
import X from 'lucide-solid/icons/x';
import { APP_NAME } from '@shared/app';
import { Show } from 'solid-js';
import { maximized } from '../store';

const ICON_PX = 14;

export function TitleBar() {
  return (
    <header class="titlebar">
      <img class="titlebar-icon" src="./icon.png" srcset="./icon.png 1x, ./icon@2x.png 2x" alt="" />
      <span class="titlebar-title">{APP_NAME.toUpperCase()}</span>
      {/* macOS draws native traffic lights; browser mode has no desktop window chrome. */}
      <Show when={window.api.platform !== 'darwin' && !window.api.isWeb}>
        <div class="titlebar-controls">
          <button class="titlebar-btn" title="Minimize" onClick={() => window.api.windowMinimize()}>
            <Minus size={ICON_PX} />
          </button>
          <button class="titlebar-btn" title={maximized() ? 'Restore' : 'Maximize'} onClick={() => window.api.windowToggleMaximize()}>
            <Show when={maximized()} fallback={<Square size={ICON_PX - 2} />}>
              <Copy size={ICON_PX - 2} />
            </Show>
          </button>
          <button class="titlebar-btn close" title="Close" onClick={() => window.api.windowClose()}>
            <X size={ICON_PX} />
          </button>
        </div>
      </Show>
    </header>
  );
}
