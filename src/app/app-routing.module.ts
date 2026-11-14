import { NgModule } from '@angular/core';
import {
  ActivatedRouteSnapshot,
  DetachedRouteHandle,
  RouteReuseStrategy,
  RouterModule,
  Routes
} from '@angular/router';
import { AppComponent } from './app.component';

const routes: Routes = [
  { path: 'lancamentos', component: AppComponent },
  { path: 'lancamentos/:monthKey/:day', component: AppComponent },
  { path: '', pathMatch: 'full', redirectTo: 'lancamentos' },
  { path: '**', redirectTo: 'lancamentos' }
];

/**
 * Reutiliza a mesma instância do `AppComponent` entre `/lancamentos` e
 * `/lancamentos/:monthKey/:day`. Sem isso, navegar para os detalhes do dia
 * recriaria o componente (recarregando todos os dados do backend e perdendo a
 * posição de scroll/filtros). O estado de "detalhes do dia" é então derivado
 * da URL (e não de um modal), mantendo back/forward do navegador funcionando.
 */
export class AppRouteReuseStrategy implements RouteReuseStrategy {
  shouldDetach(_route: ActivatedRouteSnapshot): boolean {
    return false;
  }

  store(_route: ActivatedRouteSnapshot, _handle: DetachedRouteHandle | null): void {}

  shouldAttach(_route: ActivatedRouteSnapshot): boolean {
    return false;
  }

  retrieve(_route: ActivatedRouteSnapshot): DetachedRouteHandle | null {
    return null;
  }

  shouldReuseRoute(future: ActivatedRouteSnapshot, curr: ActivatedRouteSnapshot): boolean {
    const futureComponent = future.routeConfig?.component;
    const currComponent = curr.routeConfig?.component;
    if (futureComponent && currComponent) {
      return futureComponent === currComponent;
    }
    return future.routeConfig === curr.routeConfig;
  }
}

@NgModule({
  imports: [RouterModule.forRoot(routes)],
  exports: [RouterModule],
  providers: [{ provide: RouteReuseStrategy, useClass: AppRouteReuseStrategy }]
})
export class AppRoutingModule { }
