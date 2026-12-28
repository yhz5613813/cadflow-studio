import './locale-boot';
import { createRoot } from 'react-dom/client';
import App from './App';
import { serveDrawings } from './conversation-drawing';
import './styles.css';

import './history.css';
import './step.css';
import './scene-package.css';
import './reviews.css';
import './builds.css';
import './theme.css';
import './dsh-workspace.css';
import './inspector.css';
import './studio.css';
// `view=drawings` is the hidden frame that draws the conversation's result cards; every other address is the workbench.
if (new URLSearchParams(location.search).get('view') === 'drawings') serveDrawings();
else createRoot(document.getElementById('root')!).render(<App/>);
