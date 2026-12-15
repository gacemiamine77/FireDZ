import { Component, type ReactNode } from 'react';

/** Empêche qu'une erreur d'affichage d'un écran ne bloque toute l'application. */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="m-6 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-900">
        <div className="font-semibold">Erreur d'affichage de cet écran</div>
        <div className="mt-1 font-mono text-xs">{this.state.error.message}</div>
        <button className="mt-3 rounded border border-red-300 bg-white px-3 py-1" onClick={() => this.setState({ error: null })}>Réessayer</button>
      </div>
    );
  }
}
