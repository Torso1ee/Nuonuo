import { createRoot } from 'react-dom/client';
import Cloud from './Cloud.jsx';
import '../styles.css';
import './mobile.css';

createRoot(document.getElementById('root')).render(
  <main className="cloud-page"><Cloud /></main>
);
