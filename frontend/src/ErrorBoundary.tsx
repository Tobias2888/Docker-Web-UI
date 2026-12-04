import { Component, ReactNode, ErrorInfo } from 'react';

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<{ children: ReactNode; fallback?: ReactNode }, State> {
  state: State = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('React error caught by ErrorBoundary:', error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }
      return (
        <div className="flex h-full items-center justify-center p-4">
          <div className="rounded-xl border border-rose-500 bg-rose-950 p-6 max-w-md text-center">
            <h2 className="text-lg font-semibold text-rose-300 mb-2">Something went wrong</h2>
            <pre className="text-xs text-left text-rose-200 bg-rose-900 p-3 rounded overflow-auto max-h-60">
              {this.state.error?.message}
              {this.state.error?.stack && `\n\n${this.state.error.stack}`}
            </pre>
            <button
              onClick={() => this.setState({ hasError: false, error: null })}
              className="mt-4 rounded px-3 py-1.5 text-sm bg-cyan-600 text-white hover:bg-cyan-500"
            >
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
