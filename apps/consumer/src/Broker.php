<?php

declare(strict_types=1);

namespace Hansi\Consumer;

use Utopia\DSN\DSN;
use Utopia\NATS\Connection as NatsConnection;
use Utopia\NATS\ConnectionOptions;
use Utopia\NATS\Exception\JetStreamException;
use Utopia\NATS\JetStream\ConsumerConfig;
use Utopia\Queue\Broker\Nats;
use Utopia\Queue\Broker\Provisioning;
use Utopia\Queue\Broker\Redis;
use Utopia\Queue\Codec\Compat;
use Utopia\Queue\Connection\Locking;
use Utopia\Queue\Connection\Redis as RedisConnection;
use Utopia\Queue\Consumer;
use Utopia\Queue\Publisher\Synchronous;

/**
 * The broker for Appwrite's queue, which its URL names: NATS JetStream on Cloud, Redis on a
 * self-hosted Appwrite. The queue is Appwrite's: this consumer takes up what Appwrite's
 * publisher provisioned and never changes its configuration.
 */
final class Broker
{
    /** The durable work consumer every worker of a queue shares, as Broker\Nats names it. */
    private const string WORK_CONSUMER = 'worker';

    /** Marks a work consumer that allows one delivery past the owner's attempts. */
    private const string SPARE_DELIVERY = 'utopia_queue_spare_delivery';

    /** Times a Redis claim whose worker died is requeued before it goes to the dead list. */
    private const int REAP_ATTEMPTS = Handler::ATTEMPTS;

    /** Seconds before the first look again at a queue that is not provisioned yet. */
    private const float WAIT_FIRST = 1.0;

    /** The longest pause between looks, so a queue that appears is taken up within a minute. */
    private const float WAIT_LONGEST = 60.0;

    /**
     * @param \Closure(float): bool|null $wait Pauses that many seconds between looks at a queue
     *        Appwrite has not provisioned yet, and answers false once the consumer is told to
     *        stop. Sleeps by default.
     * @return (\Closure(): (Consumer&Synchronous))|null One broker per call: a connection belongs
     *         to the worker process that opened it. Null when told to stop before the queue
     *         was provisioned.
     */
    public static function factory(
        #[\SensitiveParameter] string $url,
        string $queue,
        ?string $user = null,
        #[\SensitiveParameter] ?string $password = null,
        ?\Closure $wait = null,
    ): ?\Closure
    {
        $dsn = new DSN($url);
        $user = self::filled($user) ?? self::filled($dsn->getUser());
        $password = self::filled($password) ?? self::filled($dsn->getPassword());
        $wait ??= static function (float $seconds): bool {
            usleep((int) ($seconds * 1_000_000));

            return true;
        };

        return match ($dsn->getScheme()) {
            'nats' => self::nats($dsn, $queue, $user, $password, $wait),
            'redis' => self::redis($dsn, $user, $password),
            default => throw new \InvalidArgumentException("Not a queue this consumer can read: {$dsn->getScheme()}://"),
        };
    }

    /**
     * The settings that decide attempts and backoff live on the consumer its owner provisioned.
     * A broker that only adopts the queue still applies its own, so they are read from there.
     *
     * @param \Closure(float): bool $wait
     * @return (\Closure(): Nats)|null
     */
    private static function nats(DSN $dsn, string $queue, ?string $user, #[\SensitiveParameter] ?string $password, \Closure $wait): ?\Closure
    {
        $options = new ConnectionOptions(
            servers: 'nats://' . $dsn->getHost() . ':' . ($dsn->getPort() ?? '4222'),
            name: 'hansi',
            user: $user,
            pass: $password,
        );
        $connect = static fn (): NatsConnection => NatsConnection::connect($options);

        $stream = 'Q_' . strtoupper((string) preg_replace('/[^A-Za-z0-9_-]/', '_', $queue));
        $config = self::awaitWorkConsumer($queue, static function () use ($connect, $stream): ConsumerConfig {
            $connection = $connect();
            try {
                return $connection->jetStream()->getConsumer($stream, self::WORK_CONSUMER)->info()->config;
            } finally {
                $connection->close();
            }
        }, $wait);
        if ($config === null) {
            return null;
        }
        $settings = self::settings($config);

        return static fn (): Nats => new Nats(
            $connect,
            ackWait: $settings['ackWait'],
            maxDeliver: $settings['maxDeliver'],
            backoff: $settings['backoff'],
            maxAckPending: $settings['maxAckPending'],
            provisioning: Provisioning::Require,
            codec: new Compat(),
        );
    }

    /**
     * The work consumer's configuration, once Appwrite has provisioned the queue.
     *
     * Appwrite creates a queue's streams and work consumer on its first publish, which on a
     * fresh cluster can be hours or days away. Exiting then only crash loops the pod until
     * someone submits a review, so a queue that is not there yet (JetStream's 404, for the
     * stream or the consumer) is looked at again, with pauses that double up to a minute. It
     * logs when it starts waiting and when the queue appears, not on every look. Any other
     * failure is not one that waiting fixes, and is thrown.
     *
     * @param \Closure(): ConsumerConfig $read Reads the work consumer's configuration.
     * @param \Closure(float): bool $wait Pauses that many seconds; false to stop waiting.
     * @param (\Closure(string, array<string, mixed>): void)|null $log Where the two lines go.
     * @return ConsumerConfig|null Null when told to stop before the queue appeared.
     */
    public static function awaitWorkConsumer(string $queue, \Closure $read, \Closure $wait, ?\Closure $log = null): ?ConsumerConfig
    {
        $log ??= Log::info(...);
        $pause = self::WAIT_FIRST;
        $waiting = false;

        while (true) {
            try {
                $config = $read();
            } catch (\Throwable $error) {
                if (!self::absent($error)) {
                    throw new \RuntimeException("Could not read queue {$queue} on NATS", previous: $error);
                }
                if (!$waiting) {
                    $log('queue is not provisioned yet, waiting: Appwrite creates it on its first publish', [
                        'queue' => $queue,
                        'err' => ['name' => $error::class, 'message' => $error->getMessage()],
                    ]);
                    $waiting = true;
                }
                if (!$wait($pause)) {
                    return null;
                }
                $pause = min($pause * 2, self::WAIT_LONGEST);

                continue;
            }

            if ($waiting) {
                $log('queue provisioned', ['queue' => $queue]);
            }

            return $config;
        }
    }

    /** JetStream's answer for a stream or consumer that does not exist. */
    private static function absent(\Throwable $error): bool
    {
        return $error instanceof JetStreamException && $error->apiError?->code === 404;
    }

    /**
     * What a work consumer's configuration means for a broker that adopts it.
     *
     * @return array{ackWait: float, maxDeliver: int, backoff: list<float>|null, maxAckPending: int|null}
     */
    public static function settings(ConsumerConfig $config): array
    {
        $allowed = $config->maxDeliver ?? -1;
        $spare = isset($config->metadata[self::SPARE_DELIVERY]) && $allowed >= 1;

        return [
            'ackWait' => $config->ackWait ?? 30.0,
            // Broker\Nats has no unlimited setting: a consumer without a limit gets the largest.
            'maxDeliver' => $allowed < 1 ? PHP_INT_MAX : ($spare ? $allowed - 1 : $allowed),
            'backoff' => $config->backoff === null || $config->backoff === [] ? null : array_values($config->backoff),
            'maxAckPending' => $config->maxAckPending,
        ];
    }

    /**
     * @return \Closure(): Redis
     */
    private static function redis(DSN $dsn, ?string $user, #[\SensitiveParameter] ?string $password): \Closure
    {
        $host = $dsn->getHost();
        $port = (int) ($dsn->getPort() ?? 6379);

        return static fn (): Redis => new Redis(
            receive: new RedisConnection($host, $port, $user, $password),
            commands: new Locking(new RedisConnection($host, $port, $user, $password)),
            codec: new Compat(),
            reapMaxAttempts: self::REAP_ATTEMPTS,
        );
    }

    /** Compose passes every variable it lists, so an empty one is unset. */
    private static function filled(#[\SensitiveParameter] ?string $value): ?string
    {
        return $value === null || $value === '' ? null : $value;
    }
}
