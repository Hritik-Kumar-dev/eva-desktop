import React from 'react';

/** Keeps one broken view from blanking the whole window. Remount with `key` to reset. */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="view-error" role="alert">
        <h2 className="page-title">This view stopped working</h2>
        <p className="muted">{this.state.error.message}</p>
        <button className="primary" onClick={() => this.setState({ error: undefined })}>Try again</button>
      </div>
    );
  }
}
