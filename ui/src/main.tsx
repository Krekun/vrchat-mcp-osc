import { App } from '@modelcontextprotocol/ext-apps';
import { render } from 'preact';
import { ControlPanel } from './App';
import './styles.css';

const app = new App({ name: 'VRChat Control Panel', version: '1.0.0' });
const root = document.getElementById('app');
if (root) render(<ControlPanel app={app} />, root);
