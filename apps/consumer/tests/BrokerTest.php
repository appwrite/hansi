<?php

declare(strict_types=1);

namespace Hansi\Consumer\Tests;

use Hansi\Consumer\Broker;
use Hansi\Consumer\Outcome;
use PHPUnit\Framework\TestCase;
use Utopia\NATS\Exception\ConnectionException;
use Utopia\NATS\Exception\JetStreamException;
use Utopia\NATS\JetStream\ApiError;
use Utopia\NATS\JetStream\ConsumerConfig;

final class BrokerTest extends TestCase
{
    public function testWaitsForAQueueAppwriteHasNotProvisionedYet(): void
    {
        $answers = [
            self::jetStreamError(404, 10059, 'stream not found'),
            self::jetStreamError(404, 10059, 'stream not found'),
            // The stream is created a moment before its work consumer.
            self::jetStreamError(404, 10014, 'consumer not found'),
            new ConsumerConfig(ackWait: 1800.0, maxDeliver: 4),
        ];
        $pauses = [];
        $lines = [];

        $config = Broker::awaitWorkConsumer(
            'v1-reviews',
            static function () use (&$answers): ConsumerConfig {
                $answer = array_shift($answers);
                if ($answer instanceof \Throwable) {
                    throw $answer;
                }

                return $answer;
            },
            static function (float $seconds) use (&$pauses): bool {
                $pauses[] = $seconds;

                return true;
            },
            static function (string $message) use (&$lines): void {
                $lines[] = $message;
            },
        );

        $this->assertSame(1800.0, $config?->ackWait);
        $this->assertSame([1.0, 2.0, 4.0], $pauses);
        // Once when it starts waiting and once when the queue appears, not on every look.
        $this->assertCount(2, $lines);
        $this->assertStringContainsString('not provisioned yet', $lines[0]);
        $this->assertSame('queue provisioned', $lines[1]);
    }

    public function testWaitsAtMostAMinuteBetweenLooks(): void
    {
        $looks = 0;
        $pauses = [];

        Broker::awaitWorkConsumer(
            'v1-reviews',
            static function () use (&$looks): ConsumerConfig {
                if (++$looks <= 10) {
                    throw self::jetStreamError(404, 10059, 'stream not found');
                }

                return new ConsumerConfig();
            },
            static function (float $seconds) use (&$pauses): bool {
                $pauses[] = $seconds;

                return true;
            },
            static fn (): null => null,
        );

        $this->assertSame([1.0, 2.0, 4.0, 8.0, 16.0, 32.0, 60.0, 60.0, 60.0, 60.0], $pauses);
    }

    public function testStopsWaitingWhenToldToStop(): void
    {
        $looks = 0;

        $config = Broker::awaitWorkConsumer(
            'v1-reviews',
            static function () use (&$looks): ConsumerConfig {
                $looks++;

                throw self::jetStreamError(404, 10059, 'stream not found');
            },
            static fn (float $seconds): bool => false,
            static fn (): null => null,
        );

        $this->assertNull($config);
        $this->assertSame(1, $looks);
    }

    public function testDoesNotWaitOutAFailureThatIsNotAMissingQueue(): void
    {
        foreach ([
            self::jetStreamError(503, 10008, 'JetStream system temporarily unavailable'),
            new ConnectionException('connection refused'),
        ] as $failure) {
            $waited = false;
            try {
                Broker::awaitWorkConsumer(
                    'v1-reviews',
                    static fn (): ConsumerConfig => throw $failure,
                    static function () use (&$waited): bool {
                        $waited = true;

                        return true;
                    },
                    static fn (): null => null,
                );
                $this->fail('A ' . $failure::class . ' was waited out');
            } catch (\RuntimeException $error) {
                $this->assertSame($failure, $error->getPrevious());
            }
            $this->assertFalse($waited);
        }
    }

    private static function jetStreamError(int $code, int $errCode, string $description): JetStreamException
    {
        return new JetStreamException($description, $code, apiError: new ApiError($code, $errCode, $description));
    }

    public function testTakesTheOwnersAttemptsWithoutTheSpareDelivery(): void
    {
        $settings = Broker::settings(new ConsumerConfig(
            ackWait: 120.0,
            maxDeliver: 11,
            maxAckPending: 360,
            metadata: ['utopia_queue_spare_delivery' => 'true'],
            backoff: [120.0, 300.0, 900.0],
        ));

        $this->assertSame(
            ['ackWait' => 120.0, 'maxDeliver' => 10, 'backoff' => [120.0, 300.0, 900.0], 'maxAckPending' => 360],
            $settings,
        );
    }

    public function testTakesEveryDeliveryOfAConsumerWithoutASpare(): void
    {
        $this->assertSame(5, Broker::settings(new ConsumerConfig(maxDeliver: 5))['maxDeliver']);
    }

    public function testRetriesWithoutLimitOnAnUnlimitedConsumer(): void
    {
        $settings = Broker::settings(new ConsumerConfig(maxDeliver: -1, backoff: []));

        $this->assertSame(PHP_INT_MAX, $settings['maxDeliver']);
        $this->assertNull($settings['backoff']);
        $this->assertSame(30.0, $settings['ackWait']);
    }

    public function testRefusesAQueueItCannotRead(): void
    {
        $this->expectException(\InvalidArgumentException::class);

        Broker::factory('amqp://rabbit:5672', 'v1-reviews');
    }

    public function testKeepsTheQueueCredentialsOutOfStackTraces(): void
    {
        $ignoring = ini_set('zend.exception_ignore_args', '0');
        try {
            Broker::factory('amqp://hansi:url-secret@rabbit:5672', 'v1-reviews', 'hansi', 'password-secret');
            $this->fail('The broker accepted a queue it cannot read');
        } catch (\InvalidArgumentException $error) {
            $trace = $error->getTraceAsString();
        } finally {
            ini_set('zend.exception_ignore_args', (string) $ignoring);
        }

        $this->assertStringContainsString('Broker::factory(', $trace);
        $this->assertStringNotContainsString('url-secret', $trace);
        $this->assertStringNotContainsString('password-secret', $trace);
    }

    public function testReadsTheServicesOutcomes(): void
    {
        $this->assertSame(Outcome::Done, Outcome::fromResponse(['outcome' => 'done']));
        $this->assertSame(Outcome::Retry, Outcome::fromResponse(['outcome' => 'failed', 'retry' => true]));
        $this->assertSame(Outcome::Dead, Outcome::fromResponse(['outcome' => 'failed', 'retry' => false]));
        $this->assertSame(Outcome::Invalid, Outcome::fromResponse(['outcome' => 'invalid', 'reason' => 'x']));

        $this->expectException(\UnexpectedValueException::class);
        Outcome::fromResponse(['outcome' => 'busy']);
    }
}
