import {Activity,BarChart3,BookOpen,CalendarDays,ClipboardCheck,Crosshair,GraduationCap,House,
  Settings2,TrendingUp,Users,Zap,type LucideIcon} from 'lucide-react';
import type {Page} from './workspace-history';

// Home shortcuts and the navigation menu use the same symbol for each destination.
export const destinationIcons={
  home:House,score:Crosshair,quick:Zap,shooting:TrendingUp,
  events:CalendarDays,checkin:ClipboardCheck,results:BarChart3,
  coaching:GraduationCap,evidence:BookOpen,clubs:Users,admin:Settings2,health:Activity,
} satisfies Record<Exclude<Page,'account'>,LucideIcon>;
