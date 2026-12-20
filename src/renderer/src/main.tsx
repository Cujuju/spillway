import { render } from 'solid-js/web';
import './styles/tokens.css';
import './styles/base.css';
import './styles/appShell.css';
import './styles/components.css';
import './styles/componentSurfaces.css';
import './styles/componentRows.css';
import './styles/dashboard.css';
import './styles/dashboardAccounts.css';
import './styles/providerBands.css';
import './styles/providerBandsLayout.css';
import '@cujuju/solidjs-kv-tooltip/styles.css';
import './styles/activity.css';
import './styles/activityTables.css';
import './styles/pool.css';
import './styles/account.css';
import './styles/thinking.css';
import './styles/pages.css';
import './styles/sectionedPages.css';
import './styles/providerDialogs.css';
import { Root } from './Root';
import { initStore } from './store';
import { setHourCycle } from '@shared/timeFormat';

// Before the first render: every date and time format reads it through appLocale().
setHourCycle(window.api.hourCycle);

// Platform-specific CSS (macOS title bar) keys off this.
document.documentElement.dataset.platform = window.api.platform;

// Never rejects; Root shows its failure with a Retry.
void initStore();
render(() => <Root />, document.getElementById('root')!);
window.api.rendererMounted();
