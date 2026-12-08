import './styles.css';
import { TankTeamBattleApp } from './ui/app';

const root = document.getElementById('app');
if (root) {
  new TankTeamBattleApp(root);
}
