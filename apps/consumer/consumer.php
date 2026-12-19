<?php

declare(strict_types=1);

// Reads review jobs from Appwrite's queue with Appwrite's own queue library and hands each one
// to the Hansi service in the same container (apps/service), which starts this process.

// A stack trace prints each frame's arguments, and the queue's URL and password pass through
// the broker's: a consumer that dies before it reads the queue would write them to the logs.
ini_set('zend.exception_ignore_args', '1');

require __DIR__ . '/vendor/autoload.php';

use Hansi\Consumer\Adapter;
use Hansi\Consumer\Broker;
use Hansi\Consumer\Engine\Http;
use Hansi\Consumer\Handler;
use Hansi\Consumer\Log;
use Swoole\Coroutine;
use Utopia\Queue\Message;
use Utopia\Queue\Queue;
use Utopia\Queue\Server;

$env = static function (string $name, ?string $default = null): ?string {
    $value = getenv($name);

    return $value === false || $value === '' ? $default : $value;
};

$url = $env('HANSI_QUEUE_URL');
if ($url === null) {
    Log::error('invalid environment: HANSI_QUEUE_URL is required');
    exit(1);
}
$name = $env('HANSI_QUEUE_NAME', 'v1-reviews');
$concurrency = max(1, (int) $env('HANSI_CONCURRENCY', '4'));
$port = (int) $env('HANSI_JOBS_PORT', '8081');
// How long a stopping consumer waits for running jobs before it gives their deliveries back.
$shutdownTimeout = (float) $env('HANSI_SHUTDOWN_TIMEOUT', '3600');

// On a fresh cluster the queue may not exist until Appwrite first publishes to it, and the
// broker waits for it. A stop signal ends that wait: nothing was received, so nothing is owed.
// There is no pcntl in the image, so the pause listens for the signal through Swoole; outside
// it the default action applies, and the server installs its own handlers when it starts.
$wait = static function (float $seconds): bool {
    $signal = false;
    Coroutine\run(static function () use ($seconds, &$signal): void {
        $signal = Coroutine\System::waitSignal([SIGTERM, SIGINT], $seconds);
    });

    return $signal === false;
};

$broker = Broker::factory($url, $name, $env('HANSI_QUEUE_USER'), $env('HANSI_QUEUE_PASSWORD'), $wait);
if ($broker === null) {
    Log::info('queue consumer stopped before the queue was provisioned', ['queue' => $name]);
    exit(0);
}
$queue = new Queue($name);

$adapter = new Adapter($broker, workerNum: 1, shutdownTimeout: $shutdownTimeout);
$server = new Server($adapter);

// One per worker process, for the few jobs that go back on the queue as new messages.
$publisher = null;

$server
    ->job($name, $concurrency)
    ->inject('message')
    ->action(function (Message $message) use ($adapter, $broker, &$publisher, $queue, $port): void {
        $publisher ??= $broker();
        $handler = new Handler(
            new Http('127.0.0.1', $port),
            $publisher,
            $queue,
            static function (float $seconds) use ($adapter): bool {
                for ($left = $seconds; $left > 0 && !$adapter->stopping(); $left -= 1.0) {
                    Coroutine::sleep(min(1.0, $left));
                }

                return !$adapter->stopping();
            },
        );
        $handler($message);
    });

$server
    ->error()
    ->inject('error')
    ->action(function (\Throwable $error) use ($name): void {
        Log::error('queue job failed', [
            'queue' => $name,
            'err' => ['name' => $error::class, 'message' => $error->getMessage()],
        ]);
    });

$server
    ->workerStart()
    ->action(function () use ($name, $concurrency): void {
        Log::info('queue consumer started', ['queue' => $name, 'concurrency' => $concurrency]);
    });

$server->start();
